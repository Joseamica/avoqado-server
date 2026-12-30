---
title: Abrir una mesa y enviar la orden a cocina en la terminal
description: Abre una mesa en Mesas, agrega productos a su cuenta y envía la ronda a cocina desde la terminal.
product: tpv
category: mesas
task: abrir-mesa-y-enviar-ronda
requiredPermissions:
  - tables:update
  - orders:create
featureCode: TABLE_SERVICE
gateKind: FEATURE
versionMin: 2.9.1
sourceRepo: avoqado-tpv
sourceRef: cbac5959465fd53fb3300ed2be7b019f6a80e8b0
keywords:
  - mi ronda quedó en otra cuenta
  - abrir mesa
  - tomar orden
  - mandar a cocina
  - enviar comanda
  - agregar productos a la mesa
  - ronda
  - se borraron los productos de la mesa
  - la ronda salió doble
  - productos repetidos en la cuenta
  - se puso un descuento
  - no se puso la hora feliz
  - la mesa sale libre y ya la abrí
  - mesa abierta sin internet
  - me equivoqué de producto antes de enviar
  - quitar un producto sin enviar
  - cambiar la cantidad antes de enviar
  - buscar un producto en el menú de la mesa
  - abrir una cuenta sin mesa
  - cuenta de barra
  - ponerle nombre a la cuenta al abrirla
  - dónde están las cuentas con nombre
  - la mesa dice sin subir
  - último plano guardado
  - enviada a cocina
  - falta cargar el resto de la cuenta
  - se quitó un producto de la ronda
  - ya no está disponible
  - un producto no sale en el menú de la mesa
  - la cuenta se cerró sola
  - volver a mesas
  - cambié un precio y la mesa sigue abierta
  - bajó de precio
---

## Antes de empezar

El botón *Mesas* sale en el inicio cuando la terminal tiene encendido el *Modo Restaurante*. Si dice *Plan Pro*, el plan del negocio no incluye mesas.

## Pasos

1. En el inicio, toca *Mesas*.
2. Toca una mesa libre y, en *¿Cuántas personas?*, toca cuántas son: la mesa se abre y sale el menú. Si la mesa ya está ocupada, toca *Agregar productos*.
3. Toca cada producto, o toca la lupa para buscarlo por nombre en todo el menú. Si el producto pide opciones, elígelas y toca *Agregar · $…*.
4. Toca *Enviar ronda · $…*: sale «Ronda enviada a cocina» y ves la cuenta.
5. Para revisar antes de enviar, toca *Ver cuenta* en el menú: lo nuevo sale en *Por enviar*. Cambia la cantidad con − y +, o toca *Quitar*, y luego *Enviar ronda*.

En versiones anteriores a la 2.25.1: ajusta los *Comensales* y toca *Abrir mesa y ordenar*; en la cuenta toca *Agregar productos*, elige, toca *Listo* y luego *Enviar ronda*.

## Problemas frecuentes

- Te equivocaste antes de enviar: en la cuenta, en *Por enviar*, cambia la cantidad con − y + o toca *Quitar*. Lo ya enviado a cocina no se cambia ahí. En versiones anteriores no se puede corregir: sal de la mesa con *Descartar y salir* y captura otra vez.
- Un producto entró con un descuento que no pusiste, como «Hora feliz (20 %) −$10.00»: desde la versión 2.25.4, el que el dueño marcó para la caja se pone solo, con y sin internet, y no pide permiso ni PIN. Antes de enviar, en *Por enviar*, *Quitar* lo quita y *Volver a poner* lo regresa; para quitar ese producto, toca *Quitar producto*. Ya enviado, se quita al cobrar la mesa.
- No se puso la hora feliz: cuenta la hora en que agregas el producto. Lo que ya estaba conserva su descuento aunque se acabe la hora; lo que agregas después entra a precio normal. Si el dueño lo acaba de crear, vuelve a abrir el menú de la mesa con internet.
- «Cuenta de …. Sólo puedes verla.» o «Cuenta de …. Puedes cobrarla, no cambiarla.» (en versiones anteriores, «Mesa de … — solo lectura»): la mesa la atiende otro mesero y el negocio sólo deja cambiar su cuenta a quien la atiende.
- Cuentas con nombre, sin mesa (la barra): en *Mesas*, toca la pestaña *Sin mesa*. Ahí salen las abiertas, y *Abrir cuenta* abre una nueva: escribe el *Nombre (opcional)* y toca cuántas personas son. Para cambiarlo después, en la cuenta toca *Más acciones* (los tres puntos de arriba) y *Nombre y personas*; en versiones anteriores a la 2.25.1 el nombre sólo se pone ahí.
- En *Sin mesa* un lugar dice «2 cuentas»: dos aparatos abrieron una cuenta ahí al mismo tiempo. Tócalo y elige la tuya por su nombre. Si una quedó en $0.00 y sin productos, cancélala desde *Más acciones*.
- «La cuenta cambió en otro aparato y ya se actualizó. Revísala y envía otra vez.»: primero busca tus productos en las rondas de la cuenta. Si ya están, la ronda sí llegó: no la envíes otra vez. Si no están, toca *Enviar ronda*.
- «No se pudo cargar la cuenta — puede que ya tenga productos.»: toca *Reintentar* antes de agregar productos.
- Cambiaron un precio en el panel con la mesa abierta: lo que ya enviaste no cambia. Lo que estaba sin enviar, o guardado sin internet, se cobra al más bajo de los dos precios: el que mostraba la terminal o el nuevo. Si sale «… bajó de precio: ahora cuesta $….», la cuenta ya quedó con ese precio. En versiones anteriores de la terminal se cobra el precio nuevo: actualízala.
- Un producto no sale en el menú ni al buscarlo: en el panel lo apagaron o pausaron su categoría. Lo que ya está en una cuenta se cobra igual.
- «… ya no está disponible: se quitó de la ronda.»: el negocio apagó ese producto en el menú mientras armabas la ronda. Lo demás sigue en *Por enviar*; ofrécele otra cosa al cliente.
- «Esta cuenta ya está cobrada.», «Esta cuenta se canceló.» o «Esta cuenta se juntó con otra.», con *Volver a Mesas*: la cerraron desde otro aparato y ya no se le agrega nada. Si se juntó, sigue en la otra mesa. En versiones anteriores la cuenta parece abierta hasta que intentas cobrarla o enviar algo.
- «Productos sin enviar» al salir de la mesa: lo que está en *Por enviar* todavía no llega a cocina. Toca *Volver a la cuenta* y luego *Enviar ronda*; con *Descartar y salir* se borra.
- Saliste de la mesa y los productos ya no están: lo que no se envió con *Enviar ronda* se borra al salir. Las versiones anteriores no preguntan; envía la ronda antes de salir.
- Después de *Enviar ronda* no hace falta esperar en la mesa: la terminal termina el envío aunque salgas.
- Los productos dicen *Enviada a cocina*: la ronda ya entró y la cuenta se está actualizando. No la captures otra vez.
- «La ronda no entró a la cuenta. Revísala en «Acciones rechazadas», en el plano de mesas.», o salió un número en ese botón del plano: toca ahí. «Enviar ronda» dice la mesa, los productos y por qué no entraron; si el cliente los sigue esperando, vuelve a capturarlos en su mesa. Un gerente la quita con *Marcar resuelta*.
- «Espera a que termine de enviarse la ronda e intenta otra vez»: la cuenta no se cancela ni se junta con otra mientras su ronda va en camino.

## Sin internet

- Sin conexión, *Agregar productos* usa el menú guardado: «Sin conexión: menú guardado en la terminal. La ronda se guarda y se sube sola.». Si esa terminal nunca lo ha cargado: «Sin conexión y sin menú guardado en esta terminal. Verifica tu red e intenta de nuevo.».
- Si la conexión se cae al enviar, sale «Sin conexión — ronda guardada; se sincronizará sola» y esos productos dicen *Por sincronizar*: la ronda quedó guardada en la terminal y sube sola. No la captures otra vez.
- Arriba de lo que enviaste sale «Falta cargar el resto de la cuenta.»: lo demás de esa mesa se ve al volver la conexión. Puedes seguir agregando y enviando.
- «Lo que enviaste sin conexión está guardado en la terminal. Lo verás aquí en cuanto suba.»: la ronda está guardada aunque no salga en la lista. No la captures otra vez.
- *Mesas* dice «Último plano guardado»: son las mesas como estaban la última vez que esa terminal tuvo conexión. Otra terminal pudo abrir o cobrar alguna después.
- En el plano o en la lista, una mesa dice *Sin subir* en lugar de su importe: le falta subir una ronda o un cobro de esa terminal. Sube solo; no lo captures ni lo cobres otra vez.
- Una mesa abierta sin conexión sale en el plano de esa terminal con «Abierta sin internet» o con el nombre que le pusiste; tócala y sigue en la misma cuenta con *Ver cuenta*. En las versiones anteriores sale *Libre*: no la abras otra vez, porque al volver la conexión quedarían dos cuentas. Las demás terminales la ven cuando esa terminal recupera la conexión.
- «Tu ronda no se perdió: quedó en otra cuenta por $….»: mientras no había conexión, otra caja cobró o cerró esa cuenta, y la ronda quedó en una cuenta nueva de la misma mesa. Toca *Abrir cuenta aparte* para verla y cobrarla; no la captures otra vez.
