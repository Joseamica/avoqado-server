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
sourceRef: 60f3e38ed9146329deaf0a2d901454050c8ccaa0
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
  - la mesa sale libre y ya la abrí
  - mesa abierta sin internet
---

## Antes de empezar

El botón *Mesas* sale en el inicio cuando la terminal tiene encendido el *Modo Restaurante*. Si dice *Plan Pro*, el plan del negocio no incluye mesas.

## Pasos

1. En el inicio, toca *Mesas*.
2. Toca una mesa libre, ajusta los *Comensales* y toca *Abrir mesa y ordenar*. Si la mesa ya está ocupada, toca *Ver cuenta*.
3. Toca *Agregar productos* y toca cada producto. Si el producto pide opciones, elígelas y toca *Agregar*.
4. Toca *Listo*: lo que agregaste sale en *Por enviar*.
5. Toca *Enviar ronda*: sale «Ronda enviada a cocina».

## Problemas frecuentes

- «Mesa de … — solo lectura»: la mesa la atiende otro mesero y el negocio sólo deja cambiar su cuenta a quien la atiende.
- «La cuenta cambió en otro dispositivo — se actualizó, revisa antes de reenviar»: primero busca tus productos en las rondas de la cuenta. Si ya están, la ronda sí llegó: no la envíes otra vez. Si no están, toca *Enviar ronda*.
- «No se pudo cargar la cuenta — puede que ya tenga productos.»: toca *Reintentar* antes de agregar productos.
- «Productos sin enviar» al salir de la mesa: lo que está en *Por enviar* todavía no llega a cocina. Toca *Volver a la cuenta* y luego *Enviar ronda*; con *Descartar y salir* se borra.
- Saliste de la mesa y los productos ya no están: lo que no se envió con *Enviar ronda* se borra al salir. Las versiones anteriores no preguntan; envía la ronda antes de salir.
- Después de *Enviar ronda* no hace falta esperar en la mesa: la terminal termina el envío aunque salgas.
- «La ronda no entró a la cuenta. Revísala en «Acciones rechazadas», en el plano de mesas.», o salió un número en ese botón del plano: toca ahí. «Enviar ronda» dice la mesa, los productos y por qué no entraron; si el cliente los sigue esperando, vuelve a capturarlos en su mesa. Un gerente la quita con *Marcar resuelta*.
- «Espera a que termine de enviarse la ronda e intenta otra vez»: la cuenta no se cancela ni se fusiona mientras su ronda va en camino.

## Sin internet

- Sin conexión, *Agregar productos* usa el menú guardado: «Sin conexión: menú guardado en la terminal. La ronda se guarda y se sube sola.». Si esa terminal nunca lo ha cargado: «Sin conexión y sin menú guardado en esta terminal. Verifica tu red e intenta de nuevo.».
- Si la conexión se cae al enviar, sale «Sin conexión — ronda guardada; se sincronizará sola» y esos productos dicen *Por sincronizar*: la ronda quedó guardada en la terminal y sube sola. No la captures otra vez.
- «Lo que enviaste sin conexión está guardado en la terminal. Lo verás aquí en cuanto suba.»: la ronda está guardada aunque no salga en la lista. No la captures otra vez.
- Una mesa abierta sin conexión sale en el plano de esa terminal con «Abierta sin internet»; tócala y sigue en la misma cuenta con *Ver cuenta*. En las versiones anteriores sale *Libre*: no la abras otra vez, porque al volver la conexión quedarían dos cuentas. Las demás terminales la ven cuando esa terminal recupera la conexión.
- «Tu ronda no se perdió: quedó en otra cuenta por $….»: mientras no había conexión, otra caja cobró o cerró esa cuenta, y la ronda quedó en una cuenta nueva de la misma mesa. Toca *Abrir cuenta aparte* para verla y cobrarla; no la captures otra vez.
