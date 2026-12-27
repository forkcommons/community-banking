// The server's words that a customer can see in online banking, in Spanish: errors, statuses, alerts, codes and words to agree to.
// Each row is the English sentence, with {0}, {1} for the parts that change, and the Spanish with the same parts.
// The program writes and keeps English; the words are turned into Spanish at the edge of the online routes.
// The Spanish is not checked by a translator.
export type Lang = "en" | "es";

export const DISCLOSURE = [
  "You may get your statements, tax forms and some notices here in online banking instead of on paper. You do not have to. If you say no, they come by mail.",
  "This yes covers: account statements, tax forms, notices about your account, and the yearly papers. It does not cover notices that the law says must come on paper.",
  "You may take your yes back at any time, free. Press 'Go back to paper' on this page, or tell us at the window or by phone. Taking it back costs nothing and closes no account. It works from the next paper on.",
  "If your mail address or your phone number changes, change it here or tell us at the window.",
  "You can still ask for any paper on paper. A paper copy is free.",
  "You need: a phone or computer with a current web browser that can show a web page, a screen on which you can read it, and a way to save or print it if you want to keep it. You keep your own copy: print or save each paper.",
];
const DISCLOSURE_ES = [
  "Puede recibir aquí, en la banca en línea, sus estados de cuenta, formularios de impuestos y algunos avisos en vez de en papel. No está obligado. Si dice que no, le llegan por correo.",
  "Este sí cubre: estados de cuenta, formularios de impuestos, avisos sobre su cuenta y los papeles de cada año. No cubre los avisos que la ley dice que deben llegar en papel.",
  "Puede retirar su sí en cualquier momento, gratis. Presione 'Volver al papel' en esta página, o díganoslo en la ventanilla o por teléfono. Retirarlo no cuesta nada y no cierra ninguna cuenta. Vale desde el siguiente papel.",
  "Si cambia su dirección de correo o su número de teléfono, cámbielo aquí o díganoslo en la ventanilla.",
  "Todavía puede pedir cualquier documento en papel. Una copia en papel es gratis.",
  "Necesita: un teléfono o computadora con un navegador actual que muestre páginas web, una pantalla en la que pueda leerlas y una forma de guardarlas o imprimirlas si quiere conservarlas. Usted conserva su propia copia: imprima o guarde cada papel.",
];

const WORDS: [string, string][] = [
  ...DISCLOSURE.map((en, i): [string, string] => [en, DISCLOSURE_ES[i]!]),
  // sign-in and the second step
  ["The name, password or code is wrong. After five mistakes, wait 15 minutes.", "El nombre, la contraseña o el código no está bien. Después de cinco errores, espere 15 minutos."],
  ["Too many tries. Wait a minute and try again.", "Demasiados intentos. Espere un minuto e intente otra vez."],
  ["Please sign in.", "Por favor, entre con su nombre y contraseña."],
  ["Pretend text message: your code is {0}. It works for 10 minutes.", "Mensaje de texto de mentira: su código es {0}. Sirve por 10 minutos."],
  ["Online banking is locked for you. Please call us.", "Su banca en línea está bloqueada. Por favor, llámenos."],
  ["For your safety, give the code from your phone.", "Por su seguridad, escriba el código de su teléfono."],
  ["Too many wrong codes. Wait 15 minutes.", "Demasiados códigos equivocados. Espere 15 minutos."],
  ["That code is not right.", "Ese código no está bien."],
  ["Use at least 12 letters for the password.", "Use al menos 12 caracteres en la contraseña."],
  ["That code does not work. Ask the bank for a new one.", "Ese código no sirve. Pida uno nuevo al banco."],
  ["That name is taken. Choose another one.", "Ese nombre ya se usa. Escoja otro."],
  ["The old password is not right.", "La contraseña anterior no está bien."],
  ["Choose a new password. It must not be the old one.", "Escoja una contraseña nueva. No puede ser la anterior."],
  ["Use letters and digits for the name.", "Use letras y números en el nombre."],
  ["There is no such customer.", "No existe ese cliente."],
  ["There is no such made-up person yet.", "Todavía no existe esa persona inventada."],
  ["This is not a demo.", "Esto no es una demostración."],
  ["There is no such bank.", "No existe ese banco."],
  // alerts and messages
  ["A new device signed in", "Entró un dispositivo nuevo"],
  ["A new phone or computer signed in to online banking as {0} on {1}. If that was not you, call us at once.", "Un teléfono o computadora nueva entró a la banca en línea como {0} el {1}. Si no fue usted, llámenos de inmediato."],
  ["You signed in", "Usted entró"],
  ["Someone signed in as {0}. If that was not you, call us.", "Alguien entró como {0}. Si no fue usted, llámenos."],
  ["Your password changed", "Su contraseña cambió"],
  ["Your password changed. If that was not you, call us at once.", "Su contraseña cambió. Si no fue usted, llámenos de inmediato."],
  ["A low balance", "Saldo bajo"],
  ["Your account ending {0} has less than {1} free.", "Su cuenta que termina en {0} tiene menos de {1} disponible."],
  ["A large payment", "Un pago grande"],
  ["{0} left your account ending {1}.", "Salieron {0} de su cuenta que termina en {1}."],
  ["Your card was used", "Se usó su tarjeta"],
  ["Card ending {0}: {1} at {2} was not allowed.", "Tarjeta que termina en {0}: {1} en {2} no se permitió."],
  ["Card ending {0}: {1} at {2}.", "Tarjeta que termina en {0}: {1} en {2}."],
  ["A loan payment is late", "Un pago de préstamo está atrasado"],
  ["Loan {0} has a payment that is late. Please pay it, or call us.", "El préstamo {0} tiene un pago atrasado. Por favor, páguelo o llámenos."],
  ["Electronic papers are on", "Los papeles electrónicos están activados"],
  ["Your statements and tax forms come here now. You can go back to paper at any time, free.", "Sus estados de cuenta y formularios de impuestos ahora llegan aquí. Puede volver al papel en cualquier momento, gratis."],
  ["Back to paper", "De vuelta al papel"],
  ["Your papers will come by mail again.", "Sus papeles volverán a llegar por correo."],
  ["Your daily limit changed", "Su límite diario cambió"],
  ["It will be {0} from the next bank day.", "Será {0} a partir del próximo día bancario."],
  ["It is now {0}.", "Ahora es {0}."],
  ["Your check arrived", "Llegó su cheque"],
  ["We received your check for {0}. The money is yours to use after we looked at the pictures.", "Recibimos su cheque por {0}. Podrá usar el dinero después de que revisemos las fotos."],
  ["A check is not on your list", "Un cheque no está en su lista"],
  ["Check {0} for {1} from account ending {2} is not on the list that your business gave us. Answer yes or no in online banking before {3} today. With no answer, your business's standing choice applies.", "El cheque {0} por {1} de la cuenta que termina en {2} no está en la lista que su negocio nos dio. Responda sí o no en la banca en línea antes de las {3} de hoy. Si no hay respuesta, se aplica la decisión fija de su negocio."],
  ["Check {0} for {1} from account ending {2} is not on the list that your business gave us. Answer yes or no in online banking before {3} on {4}. With no answer, your business's standing choice applies.", "El cheque {0} por {1} de la cuenta que termina en {2} no está en la lista que su negocio nos dio. Responda sí o no en la banca en línea antes de las {3} del {4}. Si no hay respuesta, se aplica la decisión fija de su negocio."],
  ["The bank has your list of {0} checks.", "El banco tiene su lista de {0} cheques."],
  ["A list of checks is for a business account.", "Una lista de cheques es para una cuenta de negocio."],
  ["Saved. The bank must look at the signatures on this check before it can be paid.", "Guardado. El banco debe revisar las firmas de este cheque antes de pagarlo."],
  ["Saved. The bank must look at the signatures on this check, and there is not enough money. The bank decides today.", "Guardado. El banco debe revisar las firmas de este cheque, y no hay suficiente dinero. El banco decide hoy."],
  ["Saved. The check will be paid.", "Guardado. El cheque se pagará."],
  ["Saved. The check will go back.", "Guardado. El cheque se devolverá."],
  ["Saved. There is not enough money, so the bank decides today if it pays the check.", "Guardado. No hay suficiente dinero, así que el banco decide hoy si paga el cheque."],
  ["The time to answer ended at {0}. Please call us.", "La hora para responder terminó a las {0}. Por favor llámenos."],
  ["That picture is too large. Take it again at a smaller size, up to 1 MB.", "Esa foto es demasiado grande. Tómela otra vez más pequeña, de 1 MB como máximo."],
  ["The bank said yes", "El banco dijo que sí"],
  ["You may now do what your business gave you.", "Ahora puede hacer lo que su negocio le permitió."],
  ["The bank said yes to your list", "El banco aprobó su lista"],
  ["Your list goes out when the bank makes its next file.", "Su lista sale cuando el banco prepare su próximo archivo."],
  ["Your address changed", "Su dirección cambió"],
  ["Your address is now: {0}. If you did not ask for this, call us at once.", "Su dirección ahora es: {0}. Si usted no pidió esto, llámenos de inmediato."],
  ["Your application", "Su solicitud"],
  ["We need something more for your application. Please look at it.", "Necesitamos algo más para su solicitud. Por favor, véala."],
  ["Your new account is open.", "Su cuenta nueva está abierta."],
  ["Yes. Bring your first money to the bank to open the account.", "Sí. Traiga su primer dinero al banco para abrir la cuenta."],
  ["A loan officer is working on your loan application.", "Un oficial de préstamos está trabajando en su solicitud."],
  ["We could not say yes. Please call us.", "No pudimos decir que sí. Por favor, llámenos."],
  // applications
  ["We have it. Staff will look at it.", "La tenemos. El personal la revisará."],
  ["We need something from you.", "Necesitamos algo de usted."],
  ["We are checking who you are.", "Estamos comprobando quién es usted."],
  ["Yes. Come to the bank to finish.", "Sí. Venga al banco para terminar."],
  ["A loan officer is working on it.", "Un oficial de préstamos está trabajando en ella."],
  ["Say what the loan is for, and for how many months.", "Diga para qué es el préstamo y por cuántos meses."],
  ["Choose a kind of account.", "Escoja un tipo de cuenta."],
  ["You cannot open that kind of account online. Please call the bank or come in.", "No puede abrir ese tipo de cuenta en línea. Llame al banco o venga."],
  ["Each picture must be a small JPEG or PNG picture.", "Cada foto debe ser una foto JPEG o PNG pequeña."],
  ["We did not ask for more.", "No pedimos nada más."],
  ["There are many pictures on this form already. Please call us.", "Este formulario ya tiene muchas fotos. Por favor, llámenos."],
  ["The words changed since you read them. Read them again and sign.", "Las palabras cambiaron desde que las leyó. Léalas otra vez y firme."],
  ["Give your name, birth date, address, telephone and made-up tax number.", "Escriba su nombre, fecha de nacimiento, dirección, teléfono y número de impuestos inventado."],
  ["Sign in to use money of your account.", "Entre para usar dinero de su cuenta."],
  ["There are forms from here that wait already. Please call us.", "Ya hay formularios de aquí que esperan. Por favor, llámenos."],
  ["There are forms that wait already. Please call us.", "Ya hay formularios que esperan. Por favor, llámenos."],
  ["That code does not work.", "Ese código no sirve."],
  ["A made-up tax number starts with 9.", "Un número de impuestos inventado empieza con 9."],
  // electronic papers
  ["Read what you agree to first.", "Primero lea lo que va a aceptar."],
  ["That code is not right. Open the test paper and type the code that it shows.", "Ese código no está bien. Abra el papel de prueba y escriba el código que muestra."],
  ["Saved. Your papers will come here.", "Guardado. Sus papeles llegarán aquí."],
  ["Saved. Your papers will come by mail.", "Guardado. Sus papeles llegarán por correo."],
  // what was done
  ["Done.", "Listo."],
  ["Saved.", "Guardado."],
  ["Saved. {0}", "Guardado. {0}"],
  ["The bank looks at this first. It waits for a yes.", "El banco lo revisa primero. Espera un sí."],
  ["It waits for a second person of your business.", "Espera a una segunda persona de su negocio."],
  ["Above {0} a second person of your business must say yes.", "Por encima de {0}, una segunda persona de su negocio debe decir que sí."],
  ["It waits for a second person of your business. Then the bank looks at it.", "Espera a una segunda persona de su negocio. Después lo revisa el banco."],
  ["Sent. The bank will answer here.", "Enviado. El banco le contestará aquí."],
  ["We received it. Staff will look at it.", "La recibimos. El personal la revisará."],
  ["It will not be paid.", "No se pagará."],
  ["Added. A letter with a code goes to the business address.", "Agregado. Una carta con un código va a la dirección del negocio."],
  ["Saved. The bank must say yes to this person before they can say yes to others or sign.", "Guardado. El banco debe aprobar a esta persona antes de que pueda aprobar pagos de otros o firmar."],
  ["That person cannot sign in any more.", "Esa persona ya no puede entrar."],
  // refusals
  ["Only the owner of the business can do this.", "Solo el dueño del negocio puede hacer esto."],
  ["There is no such thing.", "No existe."],
  ["There is no such thing to do.", "No existe esa acción."],
  ["That key was used for something else.", "Esa clave ya se usó para otra cosa."],
  ["There is no such account.", "No existe esa cuenta."],
  ["There is no such card.", "No existe esa tarjeta."],
  ["There is no such payee.", "No existe ese beneficiario."],
  ["There is no such person.", "No existe esa persona."],
  ["There is no such request.", "No existe esa petición."],
  ["There is no such company agreement.", "No existe ese acuerdo de empresa."],
  ["There is no such application.", "No existe esa solicitud."],
  ["Your business did not give you this right.", "Su negocio no le dio este permiso."],
  ["The bank has not said yes to this person yet.", "El banco todavía no ha aprobado a esta persona."],
  ["This account is closed.", "Esta cuenta está cerrada."],
  ["Money in a certificate must stay until it ends.", "El dinero de un certificado debe quedarse hasta que termine."],
  ["The owners of this account must act together. Please come to us with all owners.", "Los dueños de esta cuenta deben actuar juntos. Por favor, venga con todos los dueños."],
  ["Only a person who signs for this account can pay from it. Please come to us with all owners who must sign.", "Solo una persona que firma por esta cuenta puede pagar con ella. Por favor, venga con todos los dueños que deben firmar."],
  ["This account cannot send money online. Please call us.", "Esta cuenta no puede enviar dinero en línea. Por favor, llámenos."],
  ["There is no such check waiting for an answer.", "No existe ese cheque esperando respuesta."],
  ["The time to answer passed.", "Ya pasó el tiempo para responder."],
  ["The account is closed. Send the check back instead.", "La cuenta está cerrada. Devuelva el cheque."],
  ["A check cannot be paid from a certificate account. Send it back instead.", "Un cheque no se puede pagar de una cuenta de certificado. Devuélvalo."],
  ["The customer stopped this check. Send it back instead.", "El cliente detuvo este cheque. Devuélvalo."],
  ["This did not work. Please call us.", "Esto no funcionó. Por favor, llámenos."],
  ["The person who asked, or who said yes for the business, may not do this now.", "La persona que lo pidió, o que dijo que sí por el negocio, no puede hacer esto ahora."],
  ["The customer's online banking is closed or locked now.", "La banca en línea del cliente está cerrada o bloqueada ahora."],
  ["That would pass your daily limit of {0}. {1} is left today.", "Eso pasaría su límite diario de {0}. Hoy quedan {1}."],
  ["Your business lets you pay up to {0} at one time.", "Su negocio le permite pagar hasta {0} de una vez."],
  ["An account number is only digits.", "Un número de cuenta solo tiene números."],
  ["We cannot send money to that account number. Look at it again.", "No podemos enviar dinero a ese número de cuenta. Revíselo."],
  ["That is not a good routing number.", "Ese número de ruta no es válido."],
  ["That account number is not good.", "Ese número de cuenta no es válido."],
  ["A check number is only digits.", "Un número de cheque solo tiene números."],
  ["A routing number has nine digits.", "Un número de ruta tiene nueve dígitos."],
  ["Type the numbers that are printed on the check.", "Escriba los números que están impresos en el cheque."],
  ["The picture is too large. Take it again, a little smaller.", "La foto es demasiado grande. Tómela otra vez, un poco más pequeña."],
  ["Only a real JPEG or PNG picture can be used.", "Solo se puede usar una foto JPEG o PNG de verdad."],
  ["Only the main owner of the account can unlock this card.", "Solo el dueño principal de la cuenta puede desbloquear esta tarjeta."],
  ["Please call us to unlock this card.", "Llámenos para desbloquear esta tarjeta."],
  ["That is many messages for one day. Please call us.", "Son muchos mensajes para un día. Por favor, llámenos."],
  ["Your agreement with the bank does not let you pay this way.", "Su acuerdo con el banco no le permite pagar así."],
  ["Your agreement with the bank does not let you collect this way.", "Su acuerdo con el banco no le permite cobrar así."],
  ["Another person must say yes. You asked for this.", "Otra persona debe decir que sí. Usted lo pidió."],
  ["Another person must say yes. Both sign-ins belong to one person.", "Otra persona debe decir que sí. Las dos entradas son de la misma persona."],
  ["Above this amount two people who sign for the account must agree. Another signer must say yes.", "Por encima de esta cantidad, dos personas que firman por la cuenta deben estar de acuerdo. Otro firmante debe decir que sí."],
  ["The person who asked may not pay this much now.", "La persona que lo pidió no puede pagar tanto ahora."],
  ["Someone else answered this already.", "Otra persona ya contestó esto."],
  ["A business can have 20 people. Close one first.", "Un negocio puede tener 20 personas. Primero quite una."],
  ["Give the day of birth of this person, or the customer number that goes with this name.", "Escriba la fecha de nacimiento de esta persona, o el número de cliente que va con este nombre."],
  ["This person has a sign-in already.", "Esta persona ya tiene una entrada."],
  // a list of a business
  ["Line {0}: {1}", "Línea {0}: {1}"],
  ["The list is empty.", "La lista está vacía."],
  ["A list can have at most 2,000 lines.", "Una lista puede tener como máximo 2,000 líneas."],
  ["write five things with commas between: name, routing number, account number, checking or savings, amount. Write amounts without commas.", "escriba cinco cosas separadas por comas: nombre, número de ruta, número de cuenta, checking o savings, cantidad. Escriba las cantidades sin comas."],
  ["the name must have 1 to 22 letters.", "el nombre debe tener de 1 a 22 letras."],
  ["that is not a good routing number.", "ese número de ruta no es válido."],
  ["the account number is not good.", "el número de cuenta no es válido."],
  ["write checking or savings.", "escriba checking o savings."],
  ["the amount must be like 1250.00 and more than zero.", "la cantidad debe escribirse como 1250.00 y ser mayor que cero."],
  // the bank's own limits, safe to show
  ["Not enough money. {0} can leave this account today.", "No hay dinero suficiente. Hoy pueden salir {0} de esta cuenta."],
  ["One picture deposit can be at most {0}", "Un depósito por foto puede ser de {0} como máximo"],
  ["Picture deposits for one customer are limited {0}", "Los depósitos por foto de un cliente tienen un límite {0}"],
  ["This check was deposited before.", "Este cheque ya se depositó."],
  ["One same-day transfer can be {0}", "Una transferencia del mismo día puede ser {0}"],
  ["Banks do not work today{0}", "Los bancos no trabajan hoy{0}"],
  ["One bill payment can be at most {0}", "Un pago de factura puede ser de {0} como máximo"],
  ["Bill payments for that day would pass {0}", "Los pagos de facturas de ese día pasarían {0}"],
  ["That payee is stopped.", "Ese beneficiario está detenido."],
  ["Read the fraud warning{0}", "Lea la advertencia sobre fraude{0}"],
  ["Only a card that is on can be locked.", "Solo se puede bloquear una tarjeta activada."],
  ["This card is locked already.", "Esta tarjeta ya está bloqueada."],
  ["This card is not locked.", "Esta tarjeta no está bloqueada."],
  ["This card is not open for changes.", "Esta tarjeta no admite cambios."],
  ["This card has ended.{0}", "Esta tarjeta venció.{0}"],
  ["These numbers overlap a checkbook{0}", "Estos números se cruzan con una chequera{0}"],
  ["You cannot add money to a certificate.", "No puede añadir dinero a un certificado."],
  ["That is more than the borrower owes. {0}", "Eso es más de lo que se debe. {0}"],
  ["Choose two different accounts.", "Escoja dos cuentas distintas."],
  ["One transfer can hold at most {0}", "Una transferencia puede ser de {0} como máximo"],
  // what a list or a line says
  ["Please call us about this.", "Por favor, llámenos sobre esto."],
  ["Please call us.", "Por favor, llámenos."],
  ["Some money cannot leave this account now. Please call us.", "Parte del dinero no puede salir de esta cuenta ahora. Por favor, llámenos."],
  ["A correction of an earlier entry", "Una corrección de un movimiento anterior"],
  ["Received", "Recibido"], ["Being collected", "En cobro"], ["Paid", "Pagado"], ["Came back unpaid", "Volvió sin pagar"], ["Taken back", "Retirado"],
  ["Changed", "Cambiada"], ["Waiting for the bank", "Esperando al banco"], ["Not changed. Please call us.", "No se cambió. Por favor, llámenos."],
  ["Waiting for a second person", "Esperando a una segunda persona"], ["Not paid", "No pagado"],
  ["Loan: {0}", "Préstamo: {0}"],
  ["Move to account {0}", "Mover a la cuenta {0}"],
  ["Send to account number ending {0}", "Enviar a la cuenta que termina en {0}"],
  ["Send to {0} at another bank", "Enviar a {0} en otro banco"],
  ["Pay loan {0}", "Pagar el préstamo {0}"],
  ["Pay list of {0} for {1}", "Lista de pagos de {0} para {1}"],
  ["Collect list of {0} for {1}", "Lista de cobros de {0} para {1}"],
  ["Pay {0}", "Pagar a {0}"],
];

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Only these sentences hold another sentence of the program in a part. In all others a part is a name, a number or typed words, and stays. */
const HOLDS_A_SENTENCE = new Set(["Saved. {0}", "Line {0}: {1}"]);
const ROWS = WORDS.map(([en, es]) => ({ nested: HOLDS_A_SENTENCE.has(en), re: new RegExp(`^${en.split(/\{\d\}/).map(esc).join("([\\s\\S]*?)")}$`), slots: [...en.matchAll(/\{(\d)\}/g)].map((m) => Number(m[1])), es, fixed: en.replace(/\{\d\}/g, "").length }))
  // The sentence with the most fixed words is tried first, so that "Pay loan {0}" comes before "Pay {0}".
  .sort((a, b) => b.fixed - a.fixed);

/** The words in the language, or null when the dictionary does not have them. */
export function known(lang: Lang, english: string): string | null {
  if (lang !== "es") return english;
  for (const r of ROWS) {
    const m = r.re.exec(english);
    if (!m) continue;
    return r.es.replace(/\{(\d)\}/g, (_, n: string) => { const part = m[r.slots.indexOf(Number(n)) + 1] ?? ""; return r.nested ? known("es", part) ?? part : part; });
  }
  return null;
}
export const say = (lang: Lang, english: string): string => known(lang, english) ?? english;
export const UNKNOWN_ERROR = "Esto no funcionó. Por favor, llámenos.";
/** An error that the dictionary does not have is never shown in English to a Spanish reader. */
export const sayError = (lang: Lang, english: string): string => known(lang, english) ?? UNKNOWN_ERROR;

// The fields of an answer that hold words of the program. `status` is a code that the screen reads, so it is not here.
const FIELDS = new Set(["error", "message", "notice", "state", "phone", "subject", "text", "memo", "disclosure", "what"]);
/** A memo is often typed by staff, so only a whole fixed sentence is turned into Spanish there. */
const FIXED = new Map(WORDS.filter(([en]) => !en.includes("{")));
/** An answer of an online route, with its words in the language. What people typed stays as they typed it. */
export function translate(lang: Lang, value: unknown, field = ""): unknown {
  if (lang !== "es") return value;
  if (typeof value === "string") return field === "error" ? sayError(lang, value) : field === "memo" ? FIXED.get(value) ?? value : FIELDS.has(field) ? say(lang, value) : value;
  if (Array.isArray(value)) return value.map((x) => translate(lang, x, field));
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const o = value as Record<string, unknown>;
    // A message that a person wrote, from the customer or from the bank, stays as written.
    if (o["kind"] === "message") return o;
    // The one name that the program writes: the label of a loan.
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, k === "name" && typeof v === "string" && String(o["id"]).startsWith("L-") ? say(lang, v) : translate(lang, v, k)]));
  }
  return value;
}
