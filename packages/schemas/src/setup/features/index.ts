// Every feature that has something to set up or something that can break, in the order shown.
// One line each: a feature's steps, checks and words live in its own file.
import { access } from "./access"
import { activity } from "./activity"
import { aiCompanies } from "./ai-companies"
import { alerts } from "./alerts"
import { apple } from "./apple"
import { backup } from "./backup"
import { claude } from "./claude"
import { clean } from "./clean"
import { files } from "./files"
import { gmail } from "./gmail"
import { googleDrive } from "./google-drive"
import { inbox } from "./inbox"
import { iphone } from "./iphone"
import { mac } from "./mac"
import { messages } from "./messages"
import { model } from "./model"
import { passkeys } from "./passkeys"
import { passwordManagers } from "./password-managers"
import { phoneAccess } from "./phone-access"
import { profile } from "./profile"
import { protonCalendar } from "./proton-calendar"
import { protonDrive } from "./proton-drive"
import { protonMail } from "./proton-mail"
import { routines } from "./routines"
import { search } from "./search"
import { shortcut } from "./shortcut"
import { simplefin } from "./simplefin"
import { standIns } from "./stand-ins"
import { things } from "./things"
import { updates } from "./updates"
import { vault } from "./vault"

export const FEATURES = [
  access,
  mac,
  vault,
  phoneAccess,
  passkeys,
  alerts,
  updates,
  model,
  profile,
  protonMail,
  protonCalendar,
  gmail,
  inbox,
  googleDrive,
  apple,
  things,
  routines,
  messages,
  files,
  protonDrive,
  simplefin,
  claude,
  aiCompanies,
  passwordManagers,
  backup,
  shortcut,
  iphone,
  clean,
  standIns,
  search,
  activity,
] as const
