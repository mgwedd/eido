// Which mail domains belong to a person rather than a business (ADR 0019, ADR 0023), and which belong
// to nobody in particular (ADR 0028). The gate asks before an email goes unasked, and core asks
// before it calls a sender a business: one list, so the two never disagree.

/**
 * Mail providers anyone can open a mailbox at, and services that hide the real address. A
 * subdomain of one counts as the provider. No such list is complete: a provider that is missing
 * reads as a business, which is why the suggested rules let nobody new be written to unasked.
 */
export const PERSONAL_DOMAINS: ReadonlySet<string> = new Set(
  `gmail.com googlemail.com icloud.com me.com mac.com aol.com aim.com proton.me protonmail.com
  protonmail.ch pm.me passmail.net passmail.com simplelogin.com duck.com mozmail.com hey.com
  fastmail.com fastmail.fm mail.com email.com usa.com zoho.com zohomail.com yandex.com yandex.ru
  ya.ru mail.ru bk.ru inbox.ru list.ru rambler.ru tutanota.com tutanota.de tutamail.com tuta.io
  tuta.com keemail.me hushmail.com mailfence.com posteo.de posteo.net mailbox.org runbox.com
  disroot.org riseup.net web.de freenet.de t-online.de arcor.de orange.fr wanadoo.fr free.fr
  laposte.net sfr.fr neuf.fr libero.it virgilio.it tiscali.it alice.it tin.it telefonica.net
  terra.com terra.com.br uol.com.br bol.com.br ig.com.br qq.com foxmail.com 163.com 126.com
  sina.com sina.cn sohu.com yeah.net 139.com 189.cn naver.com daum.net hanmail.net nate.com
  rediffmail.com comcast.net xfinity.com verizon.net att.net sbcglobal.net bellsouth.net
  pacbell.net ameritech.net swbell.net cox.net charter.net spectrum.net roadrunner.com rr.com
  twc.com earthlink.net mindspring.com optonline.net optimum.net frontier.com frontiernet.net
  windstream.net centurylink.net centurytel.net embarqmail.com q.com juno.com netzero.net
  netzero.com hawaiiantel.net hawaii.rr.com suddenlink.net mediacombb.net tds.net btinternet.com
  btopenworld.com sky.com talktalk.net virginmedia.com ntlworld.com blueyonder.co.uk shaw.ca
  rogers.com sympatico.ca telus.net videotron.ca bigpond.com bigpond.net.au optusnet.com.au
  iinet.net.au xtra.co.nz bluewin.ch ziggo.nl planet.nl kpnmail.nl telenet.be skynet.be
  excite.com lycos.com inbox.com gmx.us rocketmail.com ymail.com msn.com passport.com
  fastmail.co.uk fastmail.net startmail.com pobox.com skiff.com cock.li ctemplar.com onet.pl wp.pl
  o2.pl interia.pl op.pl gazeta.pl seznam.cz email.cz centrum.cz atlas.cz azet.sk post.cz ukr.net
  i.ua meta.ua abv.bg mail.bg sapo.pt walla.co.il walla.com citromail.hu freemail.hu inbox.lv
  inbox.lt mail.ee hot.ee otenet.gr in.gr mynet.com vodafone.it tim.it inwind.it iol.it aruba.it
  numericable.fr bbox.fr aliceadsl.fr club-internet.fr gmx.net 1und1.de kabelmail.de vodafone.de
  online.de ewetel.net telia.com spray.se bredband.net online.no telenor.no hotmail.no jubii.dk
  stofanet.dk luukku.com kolumbus.fi suomi24.fi docomo.ne.jp softbank.ne.jp ezweb.ne.jp au.com
  i.softbank.jp nifty.com biglobe.ne.jp ocn.ne.jp so-net.ne.jp hinet.net seed.net.tw pchome.com.tw
  netvigator.com singnet.com.sg streamyx.com indiatimes.com sify.com in.com telkomsa.net
  mweb.co.za webmail.co.za vodamail.co.za consultant.com engineer.com europe.com post.com
  dr.com lawyer.com accountant.com techie.com writeme.com iname.com myself.com cheerful.com
  asia.com workmail.com contractor.net financier.com programmer.net berlin.com london.com
  privaterelay.appleid.com simplelogin.io aleeas.com slmail.me addy.io anonaddy.com anonaddy.me
  relay.firefox.com cloaked.id erine.email onmicrosoft.com mailinator.com guerrillamail.com sharklasers.com 10minutemail.com temp-mail.org yopmail.com
  trashmail.com getnada.com dispostable.com maildrop.cc`
    .split(/\s+/)
    .filter((domain) => domain !== "")
)
/** Providers with a domain per country: yahoo.co.uk, hotmail.fr, outlook.com.br. */
const PERSONAL_BRANDS: ReadonlySet<string> = new Set([
  "yahoo",
  "hotmail",
  "outlook",
  "live",
  "gmx",
  "yandex",
  "aol",
  "gmail",
  "icloud",
  "msn",
])

/** The domain and every parent of it with at least two labels, the domain first. */
function withParents(domain: string): string[] {
  const labels = domain.split(".")
  return labels.slice(0, -1).map((_, index) => labels.slice(index).join("."))
}

function countryBrand(domain: string): boolean {
  const labels = domain.split(".")
  const rest = labels.slice(-3)
  // brand.tld, brand-mail.tld, or brand.co.uk and brand.com.br.
  return (
    (rest.at(-2) ?? "").split("-").some((part) => PERSONAL_BRANDS.has(part)) ||
    (rest.length === 3 &&
      PERSONAL_BRANDS.has(rest[0] ?? "") &&
      (rest[1] ?? "").length <= 3)
  )
}

/** Whether anyone can open a mailbox at a domain, as far as eido knows. */
export const isMailProvider = (domain: string): boolean =>
  withParents(domain).some((candidate) => PERSONAL_DOMAINS.has(candidate)) ||
  countryBrand(domain)

/** A domain in lower case with at least two labels, in plain ASCII. */
const PLAIN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/

/**
 * Whether a domain counts as personal: a mail provider eido knows, or a name it cannot read. One
 * written in another alphabet (`xn--` or not) can look like a different one.
 */
export function isPersonalDomain(domain: string): boolean {
  return (
    !PLAIN.test(domain) ||
    isMailProvider(domain) ||
    domain.split(".").some((label) => label.startsWith("xn--"))
  )
}

/** What a country sells names under, in front of its own two letters: co.uk, com.au, ne.jp. */
const COUNTRY_SUFFIX =
  /^(?:ac|asn|co|com|ed|edu|firm|gen|go|gob|gouv|gov|id|ind|info|ltd|me|mil|ne|net|nom|or|org|plc|sch|web)\.[a-z]{2}$/

/** What an American state gives its schools, colleges and libraries names under: k12.ny.us. */
const STATE_SUFFIX = /^(?:cc|k12|lib)\.[a-z]{2}\.us$/

/** Companies, and a few services, that give anyone a name or an address of their own under theirs. */
const OPEN_SUFFIXES: ReadonlySet<string> = new Set(
  `br.com cn.com co.com de.com eu.com gb.net jpn.com ru.com sa.com uk.com uk.net us.com za.com
  eu.org amazonaws.com amazonses.com appspot.com atlassian.net azurewebsites.net blogspot.com
  cloudfront.net ddns.net duckdns.org dyndns.org firebaseapp.com fly.dev ghost.io github.io
  gitlab.io glitch.me godaddysites.com googlegroups.com groups.io herokuapp.com hopto.org
  mailchimpapp.net mcsv.net myshopify.com neocities.org netlify.app ngrok.app ngrok.io nhs.net
  nhs.uk no-ip.org onrender.com pages.dev readthedocs.io replit.app run.app sendgrid.net
  sharepoint.com shopifyemail.com substack.com surge.sh vercel.app web.app webflow.io weebly.com
  wixsite.com wordpress.com workers.dev zapto.org zendesk.com`.split(/\s+/)
)

/**
 * Whether anybody can have an address at a domain or under it, so that it says nothing about who
 * wrote: a personal one, or one that names are given out under. A name under such a one, like
 * `hill.co.uk` or `hill.zendesk.com`, is somebody's own. No such list is complete either.
 */
export const isOpenDomain = (domain: string): boolean =>
  isPersonalDomain(domain) ||
  COUNTRY_SUFFIX.test(domain) ||
  STATE_SUFFIX.test(domain) ||
  OPEN_SUFFIXES.has(domain)
