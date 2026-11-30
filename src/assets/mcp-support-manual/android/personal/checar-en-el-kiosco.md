---
title: La coach checa su entrada y su salida en el kiosco de check-in del POS Android
description: En el kiosco de check-in (segunda pantalla), la coach toca «Coach», escribe su PIN y queda registrada su entrada o su salida, sin pasar por el POS.
product: android
category: personal
task: checar-en-el-kiosco
requiredPermissions: []
sourceRepo: avoqado-android
sourceRef: 5a3adc51c9c1fcdb8ae3706dc4fa65045174d37e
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

Sirve cuando la segunda pantalla está en «Kiosco de check-in». La coach usa el mismo PIN que en el Reloj checador del POS. El kiosco decide solo si es entrada o salida: si no tiene entrada abierta, registra la entrada; si ya la tiene, registra la salida.

## Pasos

1. En el kiosco, toca *Coach*: está arriba a la derecha en «Bienvenida» y en la lista de la clase.
2. Aparece «Escribe tu PIN para registrar tu entrada o tu salida». Escribe tu PIN (de 4 a 10 dígitos).
3. Mientras sale dice «Registrando…».
4. Lee el resultado: «✅ Entrada registrada · {nombre} · {hora}» o «✅ Salida registrada · {nombre} · {hora}». Si estabas en descanso: «✅ Salida registrada · terminó tu descanso».
5. A los pocos segundos el kiosco regresa solo a donde estaba. Si no escribes nada, el panel se cierra solo.

## Problemas frecuentes

- «PIN incorrecto»: vuelve a escribirlo. Tras 3 errores dice «PIN incorrecto. Espera 30 s» con la cuenta regresiva. Si el SERVIDOR frena por muchos intentos: «Demasiados intentos. Espera N s».
- «Tu entrada de ayer quedó cerrada como salida olvidada. Para entrar hoy, vuelve a poner tu PIN»: tu turno de otro día se cerró como salida olvidada (lo revisa tu gerente en Asistencia). Escribe tu PIN otra vez para tu entrada de hoy.
- «Tienes una entrada abierta de otro día: ciérrala en el mostrador»: el negocio no cierra solas las salidas olvidadas. La gerente la cierra en el POS o en Asistencia; después checas normal.
- Si el negocio pide foto al checar, el kiosco no toma foto: checa en el POS, en *Más* › *Reloj checador*.
- «No supimos si quedó. Vuelve a poner tu PIN y te decimos cómo quedó»: se cortó la respuesta. Vuelve a escribir tu PIN en los siguientes 2 minutos: el kiosco te dice cómo quedó sin registrar dos veces.

## Sin internet

- «Sin conexión. Registra tu entrada en el mostrador cuando vuelva el internet»: el kiosco no guarda checadas sin red. Checa cuando vuelva el internet, en el kiosco o en el POS.
