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
---

## Antes de empezar

Necesitas permiso para ver, crear y editar ligas de pago. Una liga pausada o archivada ya no deja pagar, tampoco a quien ya tenía abierta la
página de pago. Sólo puede entrar un pago que ya se estaba procesando, o una ficha de OXXO o SPEI que el cliente ya tenía.

## Pasos

1. En _Ventas_ › _Ligas de Pago_ › _Ligas de pago_, busca la liga y toca el botón ⋯ de su renglón.
2. Toca _Pausar_ para que no se puedan empezar pagos nuevos por ahora. Si ya está pausada, toca _Reanudar_ para volver a activarla.
3. Para quitarla para siempre, toca _Archivar_ y confirma con _Archivar_. Archivar no se puede deshacer.

## Problemas frecuentes

- _Pausar_ sólo sale en una liga activa y _Reanudar_ sólo en una pausada.
- Al terminar sale «Liga de pago pausada», «Liga de pago reanudada» o «Liga de pago archivada». Si sale «Error», debajo dice por qué.
- Si la liga dice _Canal desactivado_, el canal con el que cobra está apagado y tus clientes no pueden pagarla. Para volver a cobrar, un
  administrador abre _Configuración_ › _Integraciones_ › _Pagos online_ y toca el botón de encendido de ese canal: sale «Canal reactivado».
- Si a tu cliente le sale «Este intento de pago se canceló y no se cobró nada», no se le cobró: la liga se pausó o se archivó, o es de un
  solo uso y otra persona la abrió después. Si la liga sigue activa, toca _Regresar_ y lo intenta otra vez.
- «Esta liga de pago ya fue utilizada» sale en una liga de un solo uso que alguien ya pagó. Para cobrar otra vez, crea otra liga.
- «Hay un pago en proceso para esta liga. Espera la confirmación antes de intentar de nuevo.» sale en una liga de un solo uso mientras se
  confirma el pago de otra persona. Con una ficha de OXXO o SPEI, eso dura hasta que se pague o venza. Si no se sabe si un pago con tarjeta
  entró, a los 15 minutos Avoqado lo revisa y la liga no deja pagar a nadie más, para no cobrar dos veces. Si tienes prisa, crea otra liga.
