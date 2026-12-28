/** «1 lugar», «3 lugares»: la cantidad con su palabra, para los mensajes que lee una persona. */
export const cuantos = (n: number, uno: string, varios: string) => `${n} ${n === 1 ? uno : varios}`
