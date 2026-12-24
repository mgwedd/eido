// Every feature that has something to set up or something that can break, in the order shown.
// One line each: a feature's steps, checks and words live in its own file.
import { protonMail } from "./proton-mail"
import { updates } from "./updates"

export const FEATURES = [updates, protonMail] as const
