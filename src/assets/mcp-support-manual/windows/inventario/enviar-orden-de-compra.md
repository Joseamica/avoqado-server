---
title: Enviar una orden de compra y mandársela al proveedor por correo en el POS Windows
description: Marca como enviada una orden de compra en el POS Windows y mándale el pedido al proveedor por correo, aunque se caiga la red.
product: windows
category: inventario
task: enviar-orden-de-compra
requiredPermissions:
  - inventory:read
  - inventory:update
  - inventory:pos-section
featureCode: INVENTORY_TRACKING
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: fda9d3a07e68e18e653d62801880fd78d56e3a81
versionMin: 2.25.81
keywords:
  - enviar orden de compra
  - mandar la orden al proveedor
  - mandar por correo
  - reenviar correo al proveedor
  - el proveedor no recibió el correo
  - no le llegó el pedido al proveedor
  - no sabemos si el correo salió
  - la orden cambió desde que la abriste
  - el proveedor no tiene correo
  - el proveedor está dado de baja
  - le llegó dos veces el correo
  - el correo rebotó
  - dos personas mandaron el correo
  - no me sale mandar por correo
---

## Antes de empezar

*Inventario* sale si tu puesto tiene «Inventario». *Órdenes de compra* depende del plan: sin él sale con candado. Para enviar la orden y mandar el correo hace falta el permiso de editar el inventario: sin él, la orden no muestra *Mandar por correo*. El correo del proveedor se pone en el panel de Avoqado.

## Pasos

1. En *Inventario*, abre *Órdenes de compra* y toca la orden en borrador.
2. Toca *Enviar orden*. La orden queda enviada y, si el proveedor tiene correo, sale «¿Mandar el pedido a (proveedor) por correo?» con el correo al que se le manda.
3. Toca *Mandar* para que le llegue el pedido con los productos, precios y totales que ves en la orden (con la *Comisión*, si se le agregó en el panel), o *Ahora no* si se lo pasas de otra forma.
4. Si sale «¡Correo enviado!», el correo salió hacia el proveedor. En la orden se ve «Correo enviado a (correo)» con el día y la hora.
5. Para mandárselo después (u otra vez), abre la orden y toca *Mandar por correo*. Si la orden ya dice «Correo enviado a (correo)», le llega otra vez: la ventana no lo vuelve a avisar.

## Problemas frecuentes

- Si al tocar *Enviar orden* sólo sale «¡Orden enviada!», no se puede mandar por correo: abre la orden y ahí dice por qué (lo más común: el proveedor no tiene correo o está dado de baja). Si sale con «Para mandársela por correo, toca «Mandar por correo»», la pregunta no salió: abre la orden y sigue en el paso 5.
- Si sale «El correo no se confirmó» con «No pudimos confirmar si el correo salió. Toca «Reintentar»: si ya le llegó, no se le manda otro.», toca *Reintentar*: no le llega dos veces.
- Si al reintentar sale «El correo no se confirmó» con «No sabemos si salió el correo de tu primer intento, y ya no se puede repetir igual…», mientras tanto cambió lo que lleva el correo (la orden o el proveedor) o pasó mucho tiempo: ya no hay *Reintentar*. Cierra la ventana y revisa la orden (si no se ve al día, sal de la orden y vuelve a abrirla). Si el proveedor no lo recibió, toca *Mandar por correo* para mandarle la orden como está ahora.
- Si cerraste esa ventana sin reintentar, revisa la orden: si dice «Correo enviado a (correo)» con la hora de ese intento, sí salió. Si dice «No sabemos si salió el correo a (correo)» o no aparece ese intento, toca *Mandar por correo*: si la orden y el correo del proveedor siguen iguales y la mandas tú mismo, se termina ese envío y no le llega dos veces, aunque hayas cerrado la app. Si la orden o el proveedor cambiaron, si la manda otra persona o si ya pasó casi un día, es un envío nuevo: si el primero sí había salido, al proveedor le llegan dos.
- Si sale «No se pudo mandar el correo», la ventana dice por qué (por ejemplo, falta el permiso o la orden cambió). Si ya lo habías intentado y empieza con «No sabemos si salió el correo de tu primer intento», ese primer correo sí pudo llegarle.
- Si al tocar *Enviar orden* sale «La orden cambió desde que la abriste. Revísala y vuelve a tocar «Enviar orden».», alguien la editó (por ejemplo en el panel): revisa cantidades y precios (si no se ven al día, sal de la orden y vuelve a abrirla) y toca *Enviar orden* otra vez.
- Si sale «La orden cambió desde que la abriste. Ábrela de nuevo antes de mandarla.» o «El correo del proveedor cambió desde que lo viste. Ábrela de nuevo antes de mandarla.», alguien editó la orden o el correo del proveedor (por ejemplo en el panel). Cierra la ventana y revisa que la orden ya muestre lo nuevo (si no, sal de la orden y vuelve a abrirla); después toca otra vez *Mandar por correo*: se manda como quedó y al correo nuevo.
- Si al proveedor le llegó dos veces, alguien lo volvió a mandar con *Mandar por correo* (la ventana no avisa de un correo anterior: eso lo dice la orden), o dos personas lo mandaron casi al mismo tiempo (en dos aparatos, o en el aparato y el panel). Es el mismo pedido; dile que tome uno.
- Si la orden dice «Correo enviado a (correo)» y el proveedor dice que no le llegó, pídele que lo busque en su correo no deseado y revisa que su correo esté bien escrito en el panel de Avoqado. Avoqado sabe que el correo salió, no si su buzón lo aceptó: para mandárselo otra vez, toca *Mandar por correo*.
- Si la orden dice «El correo a (correo) no salió», ese intento no le llegó: toca *Mandar por correo* para mandárselo otra vez. Si debajo dice «Ya se le había mandado a (correo)» con el día y la hora, uno anterior sí salió; si dice «No sabemos si salió el correo a (correo)», uno anterior pudo haberle llegado.
- Si la orden dice «El proveedor no tiene correo. Agrégaselo en el panel de Avoqado para mandarle la orden.», agrégale el correo en el panel y vuelve a abrir la orden.
- Si la orden dice «El proveedor está dado de baja.», esa orden ya no se puede mandar por correo: pásale el pedido de otra forma, o crea la orden con un proveedor activo.
- Si sale «El correo del proveedor no es válido…», corrígelo en el panel de Avoqado y vuelve a intentarlo.
- Las órdenes del reorden automático y las compras que se registraron con la factura del proveedor no se mandan desde la computadora: la orden dice por qué.

## Sin internet

- Enviar la orden y mandar el correo necesitan internet y no quedan en cola.
- Si sale «Sin conexión. Revisa la orden cuando vuelva la red e inténtalo otra vez.» al tocar *Enviar orden*, cuando regrese la red abre la orden: si sigue en borrador, toca *Enviar orden* otra vez (no se envía dos veces).
- Al abrir la orden dice «Leyendo la orden…» (con la red lenta tarda unos segundos). Al terminar sale *Mandar por correo* o por qué esa orden no se puede mandar.
- Si la orden dice «No pudimos leer la orden de internet. Revisa la conexión y toca «Reintentar».», toca *Reintentar* ahí mismo cuando haya red: en cuanto se lee, sale *Mandar por correo* o por qué esa orden no se puede mandar.
- Si sale «Sin conexión: el correo no se mandó. Toca «Reintentar» cuando vuelva la red.» en la ventana del correo, toca *Reintentar* cuando regrese la red.
