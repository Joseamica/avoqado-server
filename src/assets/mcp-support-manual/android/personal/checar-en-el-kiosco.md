---
title: Checar entrada y salida de la coach en el kiosco de llegadas en el POS Android
description: En el kiosco de llegadas (segunda pantalla), la coach toca «Coach», escribe su PIN y queda registrada su entrada o su salida, sin pasar por el POS.
product: android
category: personal
task: checar-en-el-kiosco
requiredPermissions: []
versionMin: 2.25.65
deviceTested: 2026-11-30
sourceRepo: avoqado-android
sourceRef: 84b7b77caade4e2526ac44b0e5a18d1041473909
keywords:
  - coach checa en el kiosco
  - checar entrada en el kiosco
  - botón coach
  - la coach no puede checar
  - entrada abierta de otro día
  - no supimos si quedó
  - pin incorrecto en el kiosco
  - kiosco de check-in coach
---

## Antes de empezar

Sirve cuando la segunda pantalla está en «Kiosco de llegadas» (antes de la versión 2.25.86, «Kiosco de check-in»). Cualquier persona del equipo checa con el mismo PIN que usa en el Reloj checador del POS. El kiosco decide solo si es entrada o salida: si no tienes entrada abierta, registra tu entrada; si ya la tienes, registra tu salida. La hora del aviso sale con a. m. o p. m., por ejemplo «✅ Entrada registrada · María · 11:44 p. m.».

## Pasos

1. En el kiosco, toca *Coach*: está arriba a la derecha en «Bienvenida» y en la lista de la clase.
2. Aparece «Escribe tu PIN para registrar tu entrada o tu salida». Escribe tu PIN (de 4 a 10 dígitos) y toca *Registrar*.
3. Mientras sale dice «Registrando…».
4. Lee el resultado: «✅ Entrada registrada · {nombre} · {hora}» o «✅ Salida registrada · {nombre} · {hora}». Si estabas en descanso: «✅ Salida registrada · terminó tu descanso · {hora}».
5. Toca *Listo* para regresar a la lista al instante; si nadie lo toca, el kiosco regresa solo a los 6 segundos. Si no tocas nada en 30 segundos, el panel se cierra solo; *Cancelar* también lo cierra.

## Problemas frecuentes

- «PIN incorrecto»: vuelve a escribirlo. Tras 3 errores seguidos dice «PIN incorrecto. Espera 30 s» con la cuenta regresiva.
- «Demasiados intentos. Revisa tu checada en el mostrador»: hubo muchos PIN incorrectos en la sucursal y por un rato el kiosco no deja checar a nadie. No vuelvas a poner tu PIN: pídele a tu gerente que revise tu checada en el POS, en *Más* › *Reloj checador*, o en el panel, en *RH* › *Asistencia y turnos*.
- «Tu entrada de ayer quedó cerrada como salida olvidada. Para entrar hoy, vuelve a poner tu PIN»: tu turno de otro día se cerró como salida olvidada (lo revisa tu gerente en Asistencia). Escribe tu PIN otra vez para tu entrada de hoy.
- «Tienes una entrada abierta de otro día: ciérrala en el mostrador»: el kiosco no registró nada y esa entrada sigue abierta. Tu gerente la cierra en el POS o en Asistencia; después checas normal.
- «Tu negocio pide foto al checar: hazlo en el mostrador»: el kiosco no toma foto. Checa en el POS, en *Más* › *Reloj checador*.
- «No supimos si quedó. Vuelve a poner tu PIN ahora y te decimos cómo quedó»: se cortó la respuesta. Vuelve a escribir tu PIN enseguida: el kiosco te dice cómo quedó sin registrar dos veces.

## Sin internet

- «Sin conexión. Registra tu entrada en el mostrador cuando vuelva el internet»: el kiosco no guarda checadas sin red. Checa cuando vuelva el internet, en el kiosco o en el POS.
