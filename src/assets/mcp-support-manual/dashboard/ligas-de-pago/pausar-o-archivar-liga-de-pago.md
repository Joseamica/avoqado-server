---
title: Pausar, reanudar o archivar una liga de pago en el panel
description: Pausa, reanuda o archiva una liga de pago desde Ventas › Ligas de Pago en el panel.
product: dashboard
category: ligas-de-pago
task: pausar-o-archivar-liga-de-pago
requiredPermissions:
  - payment-link:read
  - payment-link:create
  - payment-link:update
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 4c2697fc2053fe9fb6b9782a4bf537a16f6d90ef
browserTested: 2026-12-25
keywords:
  - pausar liga
  - archivar liga
  - desactivar liga de pago
  - reanudar liga
  - borrar liga de pago
  - canal desactivado
  - este intento de pago se canceló
  - esta liga de pago ya fue utilizada
  - liga de un solo uso
  - hay un pago en proceso para esta liga
  - mercado pago no aceptó
  - no sabemos todavía si tu pago entró
---

## Antes de empezar

Necesitas permiso para ver, crear y editar ligas de pago. Una liga pausada o archivada ya no deja pagar, tampoco a quien ya tenía abierta la página de pago. Sólo puede entrar un pago que ya se estaba procesando, o una ficha de OXXO o SPEI que el cliente ya tenía.

## Pasos

1. En *Ventas* › *Ligas de Pago* › *Ligas de pago*, busca la liga y toca el botón ⋯ de su renglón.
2. Toca *Pausar* para que no se puedan empezar pagos nuevos por ahora. Si ya está pausada, toca *Reanudar* para volver a activarla.
3. Para quitarla para siempre, toca *Archivar* y confirma con *Archivar*. Archivar no se puede deshacer.

## Problemas frecuentes

- Si al terminar sale «Error», debajo dice por qué.
- Si la liga dice *Canal desactivado*, el canal con el que cobra está apagado y tus clientes no pueden pagarla. Para volver a cobrar, un administrador abre *Configuración* › *Integraciones* › *Pagos online* y toca el botón de encendido de ese canal: sale «Canal reactivado».
- Si a tu cliente le sale «Este intento de pago se canceló y no se cobró nada», no se le cobró: la liga se pausó o se archivó, o es de un solo uso y otra persona la abrió después. Si la liga sigue activa, toca *Regresar* y lo intenta otra vez.
- «Esta liga de pago ya fue utilizada» sale en una liga de un solo uso que alguien ya pagó. Para cobrar otra vez, crea otra liga.
- «Hay un pago en proceso para esta liga…» sale en una liga de un solo uso mientras se confirma el pago de otra persona. Si a los 15 minutos no se sabe si entró, Avoqado lo revisa y nadie más puede pagarla, para no cobrar dos veces. Si tienes prisa, crea otra liga.
- «Mercado Pago no aceptó tu correo»: no se le cobró; que lo corrija ahí mismo.
- «No sabemos todavía si tu pago entró»: que toque *Reintentar el mismo envío*; no cobra dos veces.
