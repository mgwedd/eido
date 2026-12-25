// Word lists the finder goes by (ADR 0023). They are English, and short on purpose: a word missing
// from the first two hides one harmless word more, and a name missing from the last one stays shown.

const words = (list: string): ReadonlySet<string> =>
  new Set(list.trim().split(/\s+/u))

/**
 * Ordinary words that are no password by themselves: what people answer when they do not give one
 * ("no idea", "on the fridge"), and what stands after the word in a title ("password manager").
 */
const ORDINARY = words(`
  a able about above account accounts active add added address admin after again ago agree ah all
  almost alone already alright also always am an and another any anybody anymore anyone anything
  anytime anyway app apparently apps are area around as ask asked asking at attached audit audits
  autofill available away awesome back backup bad bank basically be because been before behind
  being believe below best better between big bit blank book both box breach breached breaches
  bring broken browser but button by bye cabin call called came can cannot cant card case certain
  chance change changed changer changes changing chart chat check checked checking cheers clear
  click clue code codes come comes coming common complexity complimentary compromised computer
  confirm cool correct could couldnt couple course cracking currently customer dad dear default
  definitely delete deleted desk details device did didnt different digit digits do document does
  doesnt doing done dont door down downstairs drawer dunno each easy either else email emailed
  empty encrypted encryption enter entropy entry error even ever every everyone everything exactly
  excellent expiration expire expired expires expiry export extra face fact fails family far
  fatigue feel few field file files find fine finger fingerprint first fix fixed folder for forget
  forgot forgotten found frame free fridge friend from front full fun funny generator get gets
  getting give given gives giving glad go goes going gone good got gotta great group guess guest
  guests guidelines guy guys ha had haha half hang happened happy hard has hash hashed hashes
  hasnt hate have havent having he heard hello help her here hers hey hi hidden him hint his
  history hm hmm hold home honestly hope host hotel hour hours house how however hygiene i id idea
  idk if im import in included incorrect info inside instructions into invalid is isnt issue
  issues it its itself ive joking just keep keeper keeps kept key kidding kind kitchen knew know
  known knows label laptop last late later laugh leak leaked leaks least leave left length less
  let lets letter letters like line link list little local locked login logins lol long longer
  look looking looks lost lot lots love magnet mail make manager mandatory many maybe me mean
  means mentioned message messaged might migration mind mine minute minutes missing mobile mom
  moment more morning most mostly much mum must my myself name near need needed needs neither
  network never new next nice night no nobody none nope nor not note notebook notes nothing notice
  now number numbers obviously of off office often oh ok okay old omg on once one ones online only
  oops open opened or other others our ours out outdated outside over own owner page paper
  password passwords people perfect perhaps person phone pick piece place please plus policy
  possible post postcard posted poster pretty printed printout private probably problem problems
  prompt protected protection provided public put qr question questions quick quite ready really
  reason recently recovery reliable remember remind reminder request requests required requirement
  requirements requires resent reset resets reuse right room rotated rotation router rules safe
  said same saved saw say says screen search secret secrets secure security see seem seems seen
  send sending sends sent separate set sets setting settings settle setup several share shared
  sharing she sheet shop should show shown shows sign simple since site small so some somebody
  someone something somewhere soon sorry sort speak spelled spreadsheet sticker still stolen stop
  storage store stored strength strong stuff successfully such super supposed sure sync syncing
  system table take taken talk taped team tell template temporary text texted than thank thanks
  that thats the their them then there these they thing things think this those though thought
  through throughout time times tip tips to today together told tomorrow tonight too took tool
  tools top totally tried true truncated try trying turn twice two type typed typing typo
  unchanged under unfortunately unknown unless unlimited until up update updated updates upgrade
  upper upstairs us use used useful user username users uses using usual usually valid vault very
  via visible wait waiting wall want wanted wants was wasnt way we weak website week well went
  were what whatever whats when where whether which while who whole why wifi will wish with
  without wont word words work worked working works worry would written wrong wrote ya yeah year
  years yep yes yesterday yet yo you your youre yours yup zero
`)

/** Things to do, which a title starts with where it asks for a password and gives none. */
const TO_DO = words(`
  add ask bring buy call change check clean clear confirm create delete disable email enable enter
  figure find fix forgot forward get give hide improve look lookup lost mail make message move
  need note pick print protect put read recover remember remind remove rename renew replace
  request reset retrieve revoke rotate save scan see send set share show store tell test text try
  turn type update use verify want write
`)

/** A word as these lists have it: in lower case, without the signs in and around it. */
const listed = (word: string): string =>
  word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")

export const isOrdinary = (word: string): boolean => ORDINARY.has(listed(word))
export const isToDo = (word: string): boolean => TO_DO.has(listed(word))
export const isOrdinaryAbroad = (word: string): boolean =>
  ABROAD.has(listed(word))

/** What follows "is" in other languages when a text speaks about a password and gives none. */
const ABROAD = words(`
  a abgelaufen actualizada actualizado ainda aktiv al alterada alterar altijd ancora apenas as
  atualizada au auch aussi bereits bien caducada cambiada cambiar cambiare cambiata ce changer
  changé choisir com con correct correcta correta corretta dans das dasselbe de deaktiviert debole
  dein demasiado der dezelfde die diferente dimenticata distinta do débil déjà désactivé een ein
  eine einfach eingeben el en erforderlich errada errata erroné errónea escrita esqueci esquecida
  esta exigida expirada expiré faible falsch faux fort fout fraca geheim gespeichert gesperrt
  gewijzigd geändert gia giusta già gleich goed gültig het hetzelfde hier ici igual ihr il immer
  in inchangé inconnu incorrect incorrecta invalide inválida jetzt juist já kein keine korrekt la
  larga le leer leider les lo los manager mauvais me mein mesma mij mindestens misma modifié mudar
  muito muy ne necesaria necessária neue neues nicht niet nieuw nieuwe no noch nodig nog non
  notwendig nouveau nouvelle nova nueva nuova nuovo nur não nécessaire nötig o obbligatoria
  obligatoire obligatoria obrigatória olvidada olvidé ongeldig onjuist op optional os oublié para
  pas personal pessoal por privada protegida périmé redefinir reimpostare requerida requis
  resetten restablecer richiesta richtig réinitialiser sbagliata scaduta schon schwach segura sehr
  sempre seu sicher sicura siempre solo speichern stark stata stato sterk strictement su sua sur
  sécurisé también te temporanea temporária toujours trop troppo très tu tua um uma un una
  unbekannt une ungültig unsicher unten uw valida valide vereist vergessen vergeten verkeerd
  verlopen verloren verplicht votre válida wichtig wie wieder wijzigen zu zurückgesetzt
  zurücksetzen zwak à ändere ändern был была было для забыл забыла изменен изменить изменён
  менеджер не неверен неверный неправильный нового новый нужен обновлен обновлён обязателен от
  поменять просрочен сбросить сброшен слабый сменить тот уже это
`)

/** First names that are no ordinary word, place or month in English. */
const FIRST_NAMES = words(`
  aaron abdul abigail abraham ada adam adele adrian adriana agnes ahmed aidan aisha alan albert
  alejandra alejandro alessandro alex alexander alexandra alexis alfred ali alice alicia alina
  alison allison alyssa amanda amelia amir amit amy ana anastasia andrea andreas andrew andy
  angela angelina anika anita anja ann anna anne annette annie anthony antoine antonio anya ariana
  arjun arthur artur ashley astrid audrey ava avery axel barbara beatrice beatriz becky belinda
  ben benjamin bernard bernice beth bethany betty beverly bianca bjorn bob bobby boris brad
  bradley brandon brenda brendan brett brian brianna bridget brittany bruce bruno bryan caitlin
  caleb calvin cameron camila camille candice carl carla carlos carmen caroline carolyn carrie
  casey cassandra catherine cathy cecilia cedric celeste celine cesar charlene charles charlie
  chiara chloe chris christina christine christoph christopher cindy claire clara clarence claudia
  clement clint colin colleen connie connor constance corey corinne courtney craig curtis cynthia
  damien damon dan dana daniel daniela danielle danny daphne darlene darren daryl dave david
  debbie deborah debra delia denis denise dennis derek devin diana diane diego dieter dimitri dirk
  dmitri dominic donald donna doris dorothy doug douglas duncan dustin dwayne dylan ebony eddie
  edgar edith eduardo edward edwin eileen elaine eleanor elena eli elias elijah elise elizabeth
  ella ellen elliot elliott elsa emil emilia emilio emily emma enrique eric erica erik erika erin
  ernest esteban esther ethan eugene eva evan evelyn fabian fatima federico felicia felipe felix
  fernanda fernando fiona francesca francesco francis francisco franz fred freddie frederick
  frieda gabriel gabriela gabrielle gareth gary gavin geoffrey george gerald gerard gina giorgio
  giovanni giulia gloria gordon greg gregory greta gretchen guillermo gustavo gwen hannah hans
  harold harriet harry harvey hassan hector heidi helen helena helga henrik henry herbert herman
  howard hugh hugo ian ibrahim igor imran ines ingrid irene irina isaac isabel isabella isabelle
  ivan jackie jacob jacqueline jaime jake james jamie jane janet janice jared jasmin jason javier
  jean jeanette jeff jeffrey jen jenna jennifer jenny jeremy jerome jerry jesse jessica jill jim
  jimmy joan joanna joanne joaquin jochen joe joel joey johan johanna johannes john johnny jon
  jonah jonas jonathan jorge jose josef joseph josephine josh joshua joyce juan juanita judith
  judy julia julian juliana julie juliet julio julius justin karen karim karin karl karla kate
  katherine kathleen kathryn kathy katie katja katrina kayla keith kelly kelsey kendra kenneth
  kenny kevin khalid kim kimberly kirsten klaus kristen kristin kristina kurt kyle lara larry lars
  laura lauren laurence laurie lawrence leah leila lena leo leon leona leonard leonardo leslie
  leticia levi liam lilian lillian lina linda lindsay lindsey lionel lisa liz lloyd lois lorena
  lorenzo lori lorraine louis louise luca lucas lucia lucy luigi luis lukas luke lydia lynn
  mackenzie maddie madeline mahmoud malcolm malik mandy manuel marc marcel marcia marco marcos
  marcus margaret margarita maria mariam mariana marie mario marion marisol marissa marjorie
  marlene marsha marta martha martin martina marvin mary mateo mathias matt matteo matthew maureen
  maurice maxim maya megan mehmet melanie melinda melissa meredith mia michael michaela michel
  michele michelle miguel mike mila mina miranda miriam mitchell mohamed mohammed moira molly
  monica monika monique morgan moritz muhammad myriam nadia nadine nancy naomi natalia natalie
  natasha nathan nathaniel neha neil nicholas nicola nicolas nicole nigel nikita nikolai nina noah
  noel nora norma norman oksana oleg olga oliver olivia omar oscar otto owen pablo pam pamela
  paolo patricia patrick paul paula pauline pavel pedro peggy percy pete peter petra phil philip
  philippe phillip phyllis pierre priya rachel rafael raj rajesh ralph ramon raphael rashid raul
  raymond rebecca regina reginald renata renee ricardo richard rick ricky rita robert roberta
  roberto rodney rodrigo roger roland ron ronald rosa rosie ross roxanne roy rudolf rupert russell
  ruth ryan sabina sabrina sally sam samantha samir samuel sandra sanjay sara sarah sasha scott
  sean sebastian selena serena sergei sergio seth shane shannon sharon shaun shawn sheila shelley
  sheri shirley sibylle sidney silvia simon simone sofia sonia sonja sophia sophie stacey stacy
  stanley stefan stefanie stella steph stephan stephanie stephen steve steven stuart sunil susan
  susanna suzanne sven svetlana sylvia tamara tammy tania tanya tara tatiana ted teresa teri terry
  thea theo theodore theresa thierry thomas tiffany tim timothy tina tobias todd tom tomas tommy
  toni tony tracey tracy travis trevor tricia tristan troy tyler ulrich umar ursula valentina
  valerie vanessa vera veronica vicky victor vijay vikram vincent vivian vladimir walter wanda
  warren wayne wendy wilhelm william willie xavier yasmin yolanda yuri yusuf yvette yvonne zachary
  zara zoe
`)

/** Whether a word, in any case, is a first name and nothing else. */
export const isFirstName = (word: string): boolean =>
  FIRST_NAMES.has(word.toLowerCase())
