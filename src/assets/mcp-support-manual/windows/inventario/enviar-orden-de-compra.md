---
title: Enviar una orden de compra y mandársela al proveedor por correo en el POS Windows
description: Marca como enviada una orden de compra en el POS Windows y mándale el pedido al proveedor por correo, aunque se caiga la red.
product: windows
category: inventario
task: enviar-orden-de-compra
requiredPermissions:
  - inventory:read
  - inventory:update
featureCode: INVENTORY_TRACKING
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: c4cdcac60bf691b779e86f09b230ea5cd5e3a3ac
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
  - le llegó dos veces el correo
  - el correo rebotó
  - dos personas mandaron el correo
  - no me sale mandar por correo
---

## Antes de empezar

*Inventario* sale para gerente, administrador y dueño. *Órdenes de compra* depende del plan: sin él sale con candado. Para enviar la orden y mandar el correo hace falta el permiso de editar el inventario: sin él, la orden no muestra *Mandar por correo*. El correo del proveedor se pone en el panel de Avoqado.

## Pasos

1. En *Inventario*, abre *Órdenes de compra* y toca la orden en borrador.
2. Toca *Enviar orden*. La orden queda enviada y, si el proveedor tiene correo, sale «¿Mandar el pedido a (proveedor) por correo?» con el correo al que se le manda.
3. Toca *Mandar* para que le llegue el pedido con los artículos, precios y totales que ves en la orden (con la *Comisión*, si se le agregó en el panel), o *Ahora no* si se lo pasas de otra forma.
4. Si sale «¡Correo enviado!», el correo salió hacia el proveedor. En la orden se ve «Correo enviado a (correo)» con el día y la hora.
5. Para mandárselo después (u otra vez), abre la orden y toca *Mandar por correo*. Si la orden ya dice «Correo enviado a (correo)», le llega otra vez: la ventana no lo vuelve a avisar.

## Problemas frecuentes

- Si al tocar *Enviar orden* sólo sale «¡Orden enviada!», el proveedor no tiene correo. Si sale con «Para mandársela por correo, toca «Mandar por correo»», la pregunta no salió: abre la orden y sigue en el paso 5.
- Si sale «El correo no se confirmó» con «No sabemos si el correo salió. Toca «Reintentar»: si ya le llegó, no se le manda otro.» o con «El servidor no contestó. Toca «Reintentar»: si el correo ya salió, no se le manda otro.», toca *Reintentar*: no le llega dos veces.
- Si al reintentar sale «El correo no se confirmó» con «No sabemos si salió el correo de tu primer intento, y ya no se puede repetir igual…», mientras tanto cambió lo que lleva el correo (la orden o el proveedor) o pasó mucho tiempo: ya no hay *Reintentar*. Cierra la ventana y revisa la orden (si no se ve al día, sal de la orden y vuelve a abrirla). Si el proveedor no lo recibió, toca *Mandar por correo* para mandarle la orden como está ahora.
- Si cerraste esa ventana sin reintentar, la orden dice «No sabemos si salió el correo a (correo)». Si tocas *Mandar por correo* sin cerrar la app, la ventana dice «… Si ya le llegó, no se le manda otro.»: es el mismo envío y no le llega dos veces. Si no (cerraste la app o pasó mucho tiempo), es un envío nuevo: si el primero sí había salido, al proveedor le llegan dos.
- Si al tocar *Enviar orden* sale «La orden cambió desde que la abriste. Revísala y vuelve a tocar «Enviar orden».», alguien la editó (por ejemplo en el panel): revisa cantidades y precios (si no se ven al día, sal de la orden y vuelve a abrirla) y toca *Enviar orden* otra vez.
- Si sale «La orden cambió desde que la abriste. Ábrela de nuevo antes de mandarla.» o «El correo del proveedor cambió desde que lo viste. Ábrela de nuevo antes de mandarla.», alguien editó la orden o el correo del proveedor (por ejemplo en el panel). Cierra la ventana y revisa que la orden ya muestre lo nuevo (si no, sal de la orden y vuelve a abrirla); después toca otra vez *Mandar por correo*: se manda como quedó y al correo nuevo.
- Si al proveedor le llegó dos veces, alguien lo volvió a mandar con *Mandar por correo* (la ventana no avisa de un correo anterior: eso lo dice la orden), o dos personas lo mandaron casi al mismo tiempo (en dos aparatos, o en el aparato y el panel). Es el mismo pedido; dile que tome uno.
- Si la orden dice «Correo enviado a (correo)» y el proveedor dice que no le llegó, pídele que lo busque en su correo no deseado y revisa que su correo esté bien escrito en el panel de Avoqado. Avoqado sabe que el correo salió, no si su buzón lo aceptó: para mandárselo otra vez, toca *Mandar por correo*.
- Si la orden dice «El correo a (correo) no salió», ese intento no le llegó: toca *Mandar por correo* para mandárselo otra vez. Si debajo dice «Ya se le había mandado a (correo)» con el día y la hora, uno anterior sí salió; si dice «No sabemos si salió el correo a (correo)», uno anterior pudo haberle llegado.
- Si la orden dice «El proveedor no tiene correo. Agrégaselo en el panel de Avoqado para mandarle la orden.», agrégale el correo en el panel y vuelve a abrir la orden.
- Si sale «El correo del proveedor no es válido…», corrígelo en el panel de Avoqado y vuelve a intentarlo.
- Las órdenes del reorden automático y las compras que se registraron con la factura del proveedor no se mandan desde la computadora: la orden dice por qué.

## Sin internet

- Enviar la orden y mandar el correo necesitan internet y no quedan en cola.
- Si sale «Sin conexión. Revisa la orden cuando vuelva la red e inténtalo otra vez.» al tocar *Enviar orden*, cuando regrese la red abre la orden: si sigue en borrador, toca *Enviar orden* otra vez (no se envía dos veces).
- Si sale «Sin conexión. Toca «Reintentar» cuando vuelva la red: si el correo ya salió, no se le manda otro.» en la ventana del correo, toca *Reintentar* cuando regrese la red.
