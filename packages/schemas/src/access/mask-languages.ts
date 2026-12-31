// How other languages name a password and say what it is (ADR 0023). English is in mask-secrets.ts.
// As there, no pattern may backtrack without a bound.

/** Where a word starts and ends, in a language that puts spaces between words. */
const ALONE = "(?<![\\p{L}\\p{N}])"
const ENDS = "(?![\\p{L}\\p{N}])"

type Language = {
  names: readonly string[]
  /** What stands between the name and the password, apart from a colon, an equals sign or a dash. */
  is: string
}

/** "a senha e girassol": without its accent it also means "and", so one word has to end the line. */
const BARE_E = "e(?=[ \\t]{1,5}\\S{3,80}[ \\t]{0,5}(?:\\n|$))"

const SPACED: readonly Language[] = [
  // German. A name also ends a longer word: "WLAN-Passwort".
  {
    names: [
      "passw(?:o|ö|oe)rt(?:e?s|er[ns]?)?",
      "kennw(?:o|ö|oe)rt(?:e?s|er[ns]?)?",
      "zugangscodes?",
    ],
    is: "ist|lautet|war|wäre|heißt|heisst",
  },
  { names: ["mots? de passe"], is: "est|c['\\u2019]est|était|etait" },
  // Spanish. "La clave es la paciencia" is no password.
  {
    names: [
      "contrase[nñ]as?",
      `${ALONE}claves?(?=\\s{0,5}[:=]|\\s{1,5}del?\\s|\\s{1,5}es\\s{1,5}(?!(?:el|la|los|las|que|un|una|no|muy)\\s))`,
    ],
    is: "es|era|será|sera",
  },
  {
    names: [`${ALONE}senhas?`, "palavras?[ -]passe"],
    is: `é|era|será|${BARE_E}`,
  },
  // Italian, and Romanian.
  {
    names: [
      `${ALONE}parola(?: chiave| d['\\u2019]ordine|(?=\\s{0,5}[:=]|[^\\n.,;:!?]{0,40}\\s(?:è|e['\\u2019]?|era|este)\\s))`,
    ],
    is: `è|e['\\u2019]|era|este|${BARE_E}`,
  },
  { names: ["wachtwoord(?:en)?", "toegangscodes?"], is: "is|was|wordt" },
  // Swedish, Danish and Norwegian.
  {
    names: [
      "l[oö]senord(?:et|en)?",
      "passord(?:et|ene)?",
      "adgangskode[nr]?",
      "kodeord(?:et)?",
    ],
    is: "är|ar|er|var",
  },
  { names: [`${ALONE}has[lł](?:o|a|em|u)`], is: "to|jest(?: to)?|brzmi" },
  // Turkish says nothing in between.
  {
    names: [`${ALONE}[şs][iıİ]fre\\p{L}{0,8}`, `${ALONE}parola\\p{L}{1,8}`],
    is: "",
  },
  // Russian and Ukrainian.
  {
    names: ["парол(?:ь|я|ю|ем|і|и|ей)"],
    is: "это|был|был[аи]|такой|це|був|такий",
  },
  { names: ["m[aậ]t kh[aẩ]u", "mật mã"], is: "là|la" },
  // Greek, Arabic, Hebrew and Hindi.
  {
    names: ["κωδικ(?:ός|ος|ό|ο|οί|οι|ού|ου)", "συνθηματικ[όο]"],
    is: "είναι|ειναι|ήταν|ηταν",
  },
  {
    names: ["كلم[ةه] (?:ال)?(?:مرور|سر)", "(?:ال)?باس(?:و)?رد"],
    is: "هي|هو|كانت",
  },
  { names: ["ה?סיסמ[האת]"], is: "היא|הוא|זה|זאת" },
  { names: ["पासवर्ड"], is: "है|था" },
]

/** Written without spaces, so a name can touch any word. */
const CHINESE = "密[码碼]|口令"
const JAPANESE = "パスワード|暗証番号|合言葉|パス(?=[は:=])"
const KOREAN = "비밀번호|패스워드|비번"
const THAI = "รหัสผ่าน|พาสเวิร์ด"

const spacedNames = SPACED.flatMap(({ names }) => names).join("|")
/** The name of a password in any of these languages. */
export const PASSWORD_NAME = `(?:(?:${spacedNames})${ENDS}|${CHINESE}|${JAPANESE}|${KOREAN}|${THAI})`

/** Words for a sign-in code: digits beside one are the code. */
export const CODE_NAME = `(?:${ALONE}(?:c[oó]digos?|codice|kod(?:e[nr]?|u)?|код\\p{L}{0,2}|t(?:ü|ue)r-?codes?|digicodes?|(?:ال)?(?:رمز|كود)|ה?קוד|कोड|ओटीपी)${ENDS}|รหัส|验证码|驗證碼|認証コード|確認コード|인증번호)`

/** Up to five words between the name and the sign: "la contraseña del wifi es". */
const GAP = '(?:[ \\t]{1,3}[^\\s:=.,;!?"„“«]{1,30}){0,5}?'
const STILL =
  "(?:(?:immer noch|jetzt|nun|maintenant|toujours|ahora|todavía|agora|ainda|adesso|ora|ancora|nu|nog|nå|teraz|теперь|сейчас|bây giờ)[ \\t]{1,5})?"
const SIGN = "\\s{0,5}[:=]|[ \\t]{1,5}[\\u2013\\u2014-](?=\\s)"

/** Up to where the password starts, in a language that puts spaces between words. */
export const SAID_SPACED: readonly RegExp[] = [
  new RegExp(
    `(?:${SPACED.map(
      ({ names, is }) =>
        `(?:${names.join("|")})${ENDS}${GAP}(?:${SIGN}${
          is === "" ? "" : `|\\s{1,5}(?:${is})(?:\\s{0,5}:)?(?=\\s)`
        })`
    ).join("|")})\\s{0,5}${STILL}(?=\\S)`,
    "giu"
  ),
  // The English word, borrowed: "la password è girasole", "das Password ist sonnenblume".
  new RegExp(
    `(?:password|passcode|${ALONE}pin)${ENDS}${GAP}\\s{1,5}(?:ist|lautet|est|es|é|è|är|jest)(?:\\s{0,5}:)?\\s{1,5}${STILL}(?=\\S)`,
    "giu"
  ),
]
/** The same in Chinese, Japanese, Korean and Thai. */
export const SAID_UNSPACED = new RegExp(
  `(?:(?:${CHINESE})[^\\s:=,;.!?。、，]{0,8}?(?:是|为|為|改成了?|换成了?|\\s{0,5}[:=])|(?:${JAPANESE})(?:は|が|\\s{0,5}[:=])|(?:${KOREAN})(?:는|은|이|가|\\s{0,5}[:=])|(?:${THAI})\\s{0,5}(?:คือ|เป็น|[:=]))\\s{0,5}[:=]?\\s{0,5}(?=\\S)`,
  "giu"
)
/** A name with nothing after it but the password, which has to look made up. */
export const SAID_AFTER_NAME = new RegExp(
  `${PASSWORD_NAME}[ \\t]{0,5}(?=\\S)`,
  "giu"
)
/** "girasol es la contraseña" */
export const SAID_BEFORE_NAME = new RegExp(
  `(?<!\\S)(?!(?:das|dies|hier|ce|ça|cela|voici|esto|esta|este|ese|esa|isso|isto|essa|questa|questo|dit|dat|det|detta|dette|her|här|to|co|это|что|це|що|was|quel|cuál|cual|qual)\\s)(\\S{3,80}) (?:ist|est|es|é|è|is|är|er|to|jest|это|là) (?:(?:das|mein|unser|dein|le|mon|notre|ton|la|mi|tu|nuestra|a|minha|nossa|mia|nostra|het|mijn|ons|mitt|min|vårt|vores|vårt|moje|nasze|наш|мой) )?(?:[\\p{L}-]{1,20} ){0,2}${PASSWORD_NAME}`,
  "giu"
)

/** What people say about a password and is not one, with whatever follows it. */
const ABOUT =
  "nicht|noch|kein\\p{L}{0,2}|zu|sehr|immer|schon|weg|das ?selbe|das gleiche|wie (?:immer|vorher)|" +
  "pas|trop|tres|plus|encore|deja|toujours|dans|sur|le meme|la meme|celui|" +
  "muy|demasiado|igual|la misma|el mismo|la de siempre|en|no|que|nao|muito|a mesma|o mesmo|" +
  "non|troppo|molto|la stessa|lo stesso|nel|nella|sul|sulla|" +
  "niet|nog|te|erg|heel|hetzelfde|dezelfde|op|inte|fortfarande|samma|pa|ikke|(?:den |det )?samme|" +
  "nie|bardzo|tak\\p{L}{1,2} sam\\p{L}{0,2}|t(?:en|o) sam\\p{L}{0,2}|cok|ayni|yok|degil|" +
  "не|нет|нема|очень|слишком|уже|еще|тот же|такои же|тои самии|на|в|" +
  "khong|chua|da|giong|nhu|gi"
/** The same, where nothing follows, or only what a sentence goes on with. */
const STATE =
  "falsch\\p{L}{0,2}|wichtig|richtig|korrekt|ungultig|abgelaufen|gleich|geandert|zuruckgesetzt|gesperrt|sicher|unsicher|schwach|stark|erforderlich|notig|leer|geheim|vergessen|gespeichert|kurz|lang|" +
  "faux|fausse|mauvais|bon|(?:in)?correcte?|invalide|expiree?|requis|obligatoire|changee?|modifiee?|reinitialisee?|oubliee?|perdue?|identique|vide|faible|fort|court|long|necessaire|" +
  "(?:in)?correct[ao]|(?:in)?valid[ao]|caducad[ao]|expirad[ao]|vencid[ao]|cambiad[ao]|restablecid[ao]|olvidad[ao]|necesari[ao]|obligatori[ao]|obrigatori[ao]|segur[ao]|debil|fuerte|cort[ao]|larg[ao]|vaci[ao]|erronea|equivocad[ao]|" +
  "errad[ao]|(?:in)?corret[ao]|alterad[ao]|trocad[ao]|redefinid[ao]|esquecid[ao]|frac[ao]|curt[ao]|long[ao]|vazi[ao]|" +
  "sbagliat[ao]|errat[ao]|scadut[ao]|s?corrett[ao]|giust[ao]|cambiat[ao]|modificat[ao]|dimenticat[ao]|necessari[ao]|sicur[ao]|debole|forte|lung[ao]|vuot[ao]|" +
  "fout|verkeerd|onjuist|juist|goed|ongeldig|verlopen|gewijzigd|veranderd|vergeten|verplicht|nodig|veilig|zwak|sterk|kort|leeg|" +
  "fel|felaktigt|ratt|ogiltigt|utganget|andrat|bytt|glomt|sakert|svagt|starkt|tomt|forkert|feil|galt|rigtigt?|riktig|ugyldigt?|udlobet|utlopt|endret|skiftet|glemt|sikkert|" +
  "b[lł]edne|nieprawid[lł]owe|niepoprawne|z[lł]e|poprawne|dobre|wygas[lł]o|zmienione|wymagane|s[lł]abe|silne|puste|" +
  "yanl[iı]s|hatal[iı]|dogru|gecersiz|gerekli|zay[iı]f|guclu|" +
  "невер\\p{L}{1,4}|неправил\\p{L}{1,5}|правил\\p{L}{1,5}|верн\\p{L}{1,3}|истек|изменен|сброшен|нужен|слабыи|сильныи|забыт|сохранен|невірн\\p{L}{1,3}|змінен\\p{L}{0,2}|потрібен|" +
  "sai|dung"
/** Words a sentence goes on with after one of those. */
const ON =
  "und|aber|weil|fur|seit|geschrieben|et|mais|car|pour|depuis|y|pero|porque|para|desde|e|mas|ma|perche|per|en|maar|want|voor|och|men|for|og|fordi|i|ale|bo|ve|ama|и|но|а|потому|для|та|але|va|nhung|roi"
/** The word is over: "no-mans-land" and "forte.piano" go on, and can be a password. */
const OVER = "(?:[.,;:!?)\\u2026]{1,20}(?:\\s|$)|\\n|$)"
const ABOUT_SPACED = new RegExp(
  `^(?:(?:${ABOUT})(?=\\s|${OVER})|(?:${STATE})(?=\\s{0,20}${OVER}|\\s{1,5}(?:${ON})${ENDS}))`,
  "iu"
)
/** Whether this says something of a password, such as "ist falsch", and does not give it. */
export const aboutPassword = (rest: string): boolean =>
  ABOUT_SPACED.test(
    rest
      .slice(0, 80)
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .replaceAll("ø", "o")
  )

const ABOUT_UNSPACED: readonly RegExp[] = [
  /^(?:什[么麼]|多少|啥|[错錯]|不[是对對能要用同变變]|[没沒][有变變]|[对對]的|正[确確]|一[样樣]|同一|同[样樣]|同上|相同|原[来來]|之前|以前|[旧舊老新]的|默[认認]|忘|哪|[谁誰]|怎|[过過]期|必[须須填]|需要|空的|安全)/u,
  /^(?:何|なに|なん|違|ちが|間違|正し|同じ|おなじ|変|まだ|もう|忘|必要|以下|下記|上記|こちら|これ|それ|ここ|そこ|無|ない|なし|合って|安全|弱|強|教え|知|わか|分か|リセット|いつも|前と|そのまま|秘密|再)|^[^\n。]{0,60}?(?:ました|ません|ます|ください|下さい|ない|たい|った|する|される|ですか|かな)(?:[。!?\s]|$)/u,
  /^(?:틀[렸리린]|맞[아았는]|같[아은]|똑같|아직|변경|바뀌|바뀐|바꿔|바꾸|바꿨|잘못|필요|뭐|뭔|무엇|이거|이것|그거|그것|없[어었는습]|안 |못 |모르|몰라|다시|다르|달라|만료|초기화|그대로|예전|이전|기억|어디|어떻|왜 |알려|보내|설정)/u,
]
/** A password in letters of the keyboard, and what is stuck to it, or else all up to a pause. */
const VALUE_UNSPACED =
  /^(?:[\x21-\x7e]+(?:[ \t][\x21-\x7e]+){0,12}[^\s\x21-\x7e。、」』”]{0,40}|[^\n。、,;!?」』”]{1,60})/u

/** How long the password at the start of `rest` is, or 0 when this only says something of one. */
export function unspacedLength(rest: string): number {
  if (ABOUT_UNSPACED.some((about) => about.test(rest))) return 0
  const [value = ""] = VALUE_UNSPACED.exec(rest) ?? []
  return value.replace(/[\s.,;:!?)]+$/u, "").length
}
