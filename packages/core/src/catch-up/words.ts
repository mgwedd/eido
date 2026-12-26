import { normalize } from "../index/text"
import type { Category } from "./types"

// What the subject and the sender's address of a program's mail say it is about, by plain words. The
// words are English, with the common ones of German, French, Spanish, Italian, Portuguese and Dutch.
// They run on the subject in lower case without accents. Nothing here decides that mail is a
// program's: sort.ts does that first.

/** Lower case, full-width letters folded, accents gone, one space between words. */
export const fold = (subject: string): string =>
  normalize(subject.normalize("NFKC")).replace(/\s+/g, " ").trim()

/** Whether the words below can say anything of a subject: it has Latin letters, and no others. */
export const isReadable = (subject: string): boolean =>
  /\p{Script=Latin}/u.test(subject) &&
  !/[^\P{L}\p{Script=Latin}\p{Script=Common}]/u.test(subject)

const any = (...words: string[]): RegExp =>
  new RegExp(`(?<![a-z0-9])(?:${words.join("|")})(?![a-z0-9])`)

/** A one-time code is worthless once it is a few days old. */
const ONE_TIME_CODE =
  /\b(?:verification|security|login|log-?in|sign-?in|access|confirmation|authentication|one[- ]time) (?:code|passcode|password|pin)\b|\b(?:code|otp|passcode)\b.{0,12}\b\d{4,8}\b|\b\d{4,8}\b is your\b/
const CODE_CHANGED = any(
  "changed",
  "reset",
  "updated",
  "new",
  "added",
  "removed",
  "expired"
)
/** Said of a site's own rules, not of anything the owner has to do. */
const SITE_RULES =
  /\b(?:privacy (?:policy|notice|statement)|cookie policy|terms (?:of (?:service|use)|and conditions)|user agreement|service agreement)\b/g

/** Security, money going wrong, health, the law, work, or words a person sent through a service. */
const CARE = any(
  "security",
  "passwords?",
  "sign-? ?ins?",
  "log-? ?ins?",
  "signed in",
  "logged in",
  "new device",
  "verify",
  "verification",
  "suspicious",
  "unusual",
  "unauthori[sz]ed",
  "fraud(?:ulent)?",
  "breach",
  "compromised",
  "locked",
  "suspended",
  "suspension",
  "deactivat\\w*",
  "restricted",
  "terminat\\w*",
  "action (?:is )?(?:required|needed)",
  "urgent",
  "immediate(?:ly)?",
  "important (?:notice|information|message|account|tax|changes?)",
  "declined",
  "fail(?:ed|ure)",
  "unsuccessful",
  "could ?n[o']t",
  "unable to",
  "problem with",
  "issue with",
  "cancel(?:l?ed|lation)?",
  "delayed",
  "gate change",
  "dispute",
  "chargeback",
  "overdraft",
  "overdrawn",
  "low balance",
  "insufficient",
  "legal",
  "court",
  "lawsuit",
  "summons",
  "subpoena",
  "attorney",
  "lawyer",
  "settlement",
  "tax(?:es)?",
  "1099",
  "w-?2",
  "insurance",
  "your claim",
  "claim (?:number|status|#?\\d+)",
  "contract",
  "agreement",
  "lease",
  "signature",
  "please sign",
  "document (?:to|for) (?:sign|review)",
  "review and sign",
  "(?:test|lab) results?",
  "prescription",
  "doctor",
  "medical",
  "patient",
  "interview",
  "job offer",
  "offer letter",
  "your application",
  "new message",
  "message from",
  "sent you",
  "messaged you",
  "mentioned you",
  "replied to you",
  "shared .{1,40} with you",
  "visa application",
  "passport",
  "immigration",
  "recall",
  "emergency",
  // German
  "sicherheit\\w*",
  "passwort",
  "anmeldung",
  "gesperrt",
  "betrug\\w*",
  "dringend",
  "fehlgeschlagen",
  "gericht",
  "steuer\\w*",
  "versicherung\\w*",
  "vertrag\\w*",
  "kundigung",
  "storniert",
  "befund",
  // French
  "securite",
  "mot de passe",
  "connexion",
  "suspendu",
  "fraude",
  "urgente?",
  "refuse",
  "echec",
  "tribunal",
  "impots?",
  "assurance",
  "contrat",
  "resiliation",
  "annule\\w*",
  // Spanish and Portuguese
  "seguridad",
  "contrasena",
  "inicio de sesion",
  "suspendid[ao]",
  "rechazad[ao]",
  "juzgado",
  "impuestos?",
  "seguros?",
  "contrato",
  "cancelad[ao]",
  "seguranca",
  "senha",
  "suspens[ao]",
  "recusad[ao]",
  "impostos?",
  // Italian
  "sicurezza",
  "accesso",
  "sospes[ao]",
  "frode",
  "rifiutat[ao]",
  "tribunale",
  "tasse",
  "assicurazione",
  "contratto",
  "annullat[ao]",
  // Dutch
  "beveiliging\\w*",
  "wachtwoord",
  "geblokkeerd",
  "mislukt",
  "belasting\\w*",
  "verzekering\\w*",
  "geannuleerd"
)

/** A day by which something is wanted, or money that may still have to be paid. */
const DUE = any(
  "due",
  "overdue",
  "deadline",
  "expir(?:e|es|ed|ing|ation|y)",
  "ends (?:soon|today|tomorrow)",
  "renew(?:al|als|s|ed|ing)?",
  "reminder",
  "last (?:day|chance)",
  "final (?:notice|reminder)",
  "rsvp",
  "appointment",
  "check-? ?in",
  "invitation",
  "invited",
  "bill",
  "invoice",
  "amount owed",
  "balance",
  "payable",
  "unpaid",
  "installment",
  "statement",
  "(?:trial|subscription|membership|plan) (?:is )?end(?:s|ing)?",
  // German
  "rechnung",
  "mahnung",
  "fallig\\w*",
  "zahlungserinnerung",
  "erinnerung",
  "frist",
  "lauft (?:\\w+ )?ab",
  "termin",
  "einladung",
  // French
  "facture",
  "echeance",
  "impayee?",
  "relance",
  "rappel",
  "expire",
  "rendez-vous",
  "invitation",
  "dernier avis",
  // Spanish and Portuguese
  "factura",
  "vencimiento",
  "vence",
  "vencid[ao]",
  "impago",
  "recordatorio",
  "cita",
  "caduca",
  "invitacion",
  "fatura",
  "boleto",
  "vencimento",
  "lembrete",
  "consulta",
  "convite",
  "expira",
  // Italian
  "fattura",
  "scadenza",
  "scade",
  "sollecito",
  "promemoria",
  "appuntamento",
  "invito",
  // Dutch
  "factuur",
  "aanmaning",
  "vervalt",
  "verloopt",
  "herinnering",
  "afspraak",
  "uitnodiging"
)

/** Money that was paid: such an invoice asks for nothing. */
const PAID = any(
  "receipt",
  "paid",
  "payment (?:received|confirmation|confirmed)",
  "thank you for your (?:payment|order|purchase)",
  "order confirm\\w*",
  "quittung",
  "zahlung erhalten",
  "bezahlt",
  "recu",
  "paiement recu",
  "recibo",
  "pago recibido",
  "pagamento (?:recebido|ricevuto)",
  "ricevuta",
  "betaald"
)
/** The words of an advertisement, which has a last day for everything. */
const PROMOTION =
  /\d ?%|\b(?:sale|deals?|offers?|coupon|promo|discount|free shipping|webinar|save \W?\d|rabatt|angebote?|soldes|offre|rebajas|oferta|saldi|sconto|desconto|korting|aanbieding)\b/

/**
 * Whether a subject asks for the owner's eyes: `date` for a day or a payment, `care` for security,
 * trouble, health, the law or a person's words. `advertised` is mail from a mailing list, where the
 * last day of a sale is no deadline.
 */
export function attentionOf(
  folded: string,
  advertised: boolean
): "date" | "care" | null {
  if (ONE_TIME_CODE.test(folded) && !CODE_CHANGED.test(folded)) return null
  const subject = folded.replace(SITE_RULES, " ")
  if (CARE.test(subject)) return "care"
  if (!DUE.test(subject) || PAID.test(subject)) return null
  return advertised && PROMOTION.test(subject) ? null : "date"
}

const TRAVEL = any(
  "itinerary",
  "boarding pass",
  "flights?",
  "e-?tickets?",
  "hotel",
  "booking (?:confirm\\w*|reference)",
  "reservation",
  "trip to",
  "your (?:trip|stay)",
  "flug\\w*",
  "buchung\\w*",
  "reise\\w*",
  "reservations?",
  "voyage",
  "vuelo",
  "reserva",
  "viaje",
  "viagem",
  "volo",
  "prenotazione",
  "viaggio",
  "vlucht",
  "boeking"
)
const RECEIPTS = any(
  "receipt",
  "invoice",
  "bill",
  "payment",
  "paid",
  "refund(?:ed)?",
  "order (?:confirm\\w*|received|#?\\d+)",
  "your (?:order|purchase)",
  "rechnung",
  "quittung",
  "zahlung",
  "bestellung",
  "facture",
  "recu",
  "paiement",
  "commande",
  "factura",
  "recibo",
  "pago",
  "pedido",
  "fatura",
  "pagamento",
  "fattura",
  "ricevuta",
  "ordine",
  "factuur",
  "betaling",
  "bestelling"
)
const SHIPPING = any(
  "shipped",
  "shipment",
  "shipping",
  "deliver(?:y|ed|ing)",
  "on its way",
  "tracking",
  "package",
  "parcel",
  "lieferung",
  "versandt",
  "livraison",
  "expedie",
  "envio",
  "entrega",
  "spedito",
  "consegna",
  "verzonden",
  "bezorg\\w*"
)
const EVENTS = any(
  "invitation",
  "invited",
  "rsvp",
  "webinar",
  "event",
  "calendar",
  "tickets?",
  "einladung",
  "veranstaltung",
  "evenement",
  "evento",
  "invito",
  "uitnodiging"
)
const ACCOUNTS = any(
  "account",
  "password",
  "security",
  "sign-? ?in",
  "log-? ?in",
  "verify",
  "verification",
  "code",
  "statement",
  "balance",
  "subscription",
  "membership",
  "privacy",
  "terms",
  "welcome to",
  "konto",
  "passwort",
  "compte",
  "mot de passe",
  "cuenta",
  "contrasena",
  "conta",
  "senha",
  "rekening",
  "wachtwoord"
)
const DIGEST = any("newsletter", "digest", "weekly", "daily", "issue #?\\d+")

const BY_SUBJECT: readonly [RegExp, Category][] = [
  [DIGEST, "newsletters"],
  [SHIPPING, "shopping"],
  [TRAVEL, "travel"],
  [EVENTS, "events"],
  [RECEIPTS, "receipts"],
  [ACCOUNTS, "accounts"],
  [PROMOTION, "shopping"],
]

/** Services whose mail is about one thing, by the name above their top-level domain. */
const BY_SERVICE: Readonly<Record<string, Category>> = {
  airbnb: "travel",
  booking: "travel",
  discordapp: "social",
  eventbrite: "events",
  expedia: "travel",
  facebookmail: "social",
  hotels: "travel",
  instagram: "social",
  linkedin: "social",
  meetup: "events",
  nextdoor: "social",
  pinterest: "social",
  quora: "social",
  reddit: "social",
  redditmail: "social",
  snapchat: "social",
  substack: "newsletters",
  tiktok: "social",
  tripadvisor: "travel",
  twitter: "social",
  x: "social",
}
const BY_MAILBOX: readonly [RegExp, Category][] = [
  [/^(?:news|newsletters?|digest|editorial)$/, "newsletters"],
  [/^(?:receipts?|invoices?|invoicing|billing|payments?|orders?)$/, "receipts"],
  [/^(?:shipping|shipment|delivery|tracking)$/, "shopping"],
  [/^(?:deals|offers|promo|promotions|marketing|sales|rewards)$/, "shopping"],
  [/^(?:accounts?|security|statements?)$/, "accounts"],
  [/^(?:events?|calendar|tickets?)$/, "events"],
  [/^(?:travel|reservations?|bookings?|itinerary)$/, "travel"],
]

/** The name a domain was registered under: `example` of `mail.example.co.uk`. */
export function siteOf(address: string): string {
  const labels = address
    .slice(address.lastIndexOf("@") + 1)
    .split(".")
    .slice(0, -1)
  const last = labels.at(-1) ?? ""
  // `co.uk`, `com.br`: a short second level is part of the ending.
  return labels.length > 1 && /^(?:com?|org|net|gov|ac|edu)$/.test(last)
    ? (labels.at(-2) ?? "")
    : last
}

export const localPart = (address: string): string =>
  address.slice(0, address.lastIndexOf("@")).split("+")[0] ?? ""

/** What a program's mail is about, or null when neither its subject nor its sender says. */
export function categoryOf(folded: string, address: string): Category | null {
  const service = BY_SERVICE[siteOf(address)]
  if (service !== undefined) return service
  const pieces = localPart(address).split(/[._-]/)
  const mailbox = BY_MAILBOX.find(([pattern]) =>
    pieces.some((piece) => pattern.test(piece))
  )?.[1]
  // A newsletter writes about flights and bills; its subject says nothing of what it is.
  if (mailbox === "newsletters") return mailbox
  return (
    BY_SUBJECT.find(([pattern]) => pattern.test(folded))?.[1] ?? mailbox ?? null
  )
}

/** Questions a program's mail asks in its reader's place: "Can I return my order?" */
const ASKED_FOR_THE_READER =
  /\b(?:do|does|can|could|should|may|if|when|how|where|why|did|will|am|part|as) I\b/gi
/** The way one person writes to another, which no receipt or notice does. */
const PERSONAL =
  /\bI(?:['\u2019](?:m|ll|ve|d))?\b(?= \p{Ll})|\b(?:[Ll]et me know|[Cc]ould you|[Cc]an you|[Ww]ould you|[Aa]re you (?:able|free|still))\b/u

/** Whether a mail speaks to its reader the way a person does. English only. */
export const speaksLikeAPerson = (body: string): boolean =>
  PERSONAL.test(body.replace(ASKED_FOR_THE_READER, " "))
