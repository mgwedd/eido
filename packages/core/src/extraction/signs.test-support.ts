// Made-up mail for the prefilter: what asks for money or for something by a date, and what does not.

/** Every one of these asks for something, so the model must be shown it. */
export const asks: readonly string[] = [
  "Your December bill is ready.\n\nAmount due: $84.20\nDue date: December 27, 2026",
  "Please pay $84.20 by December 27, 2026.",
  "Invoice 5521\nTotal: $84.20\nPayment due December 27, 2026",
  "Your statement is ready. Minimum payment $35.00 due on 12/27/2026.",
  "Your rent of $1,250.00 is due on January 1, 2027.",
  "Your balance of $84.20 is due December 27.",
  "Autopay is off. Pay your bill by Dec 27 to avoid a late fee.",
  "Payment is overdue. Please pay $84.20 now.",
  "Please sign and return the form before Friday, December 27.",
  "Your subscription will renew on January 3 for $12.",
  "This bill is due by December 27.",
  // A landlord, a day written as a number of the month.
  "Hi Sam,\n\nA reminder that the rent for apartment 2 is due on the 1st. It is $1,250 as before.\n\nThanks,\nPat",
  // Property tax, day before month.
  "Second half of your 2026 property tax: 1.840,00 EUR, payable by 31.01.2027. Parcel 12-104.",
  // A school form.
  "Dear parents,\n\nThe signed permission slip for the museum trip has to be handed in to the office by Thursday. We cannot take a child without it.",
  // A parking ticket.
  "Citation 7730921\nViolation: expired meter\nFine: $65.00\nYou have 21 days to pay or contest this citation. A penalty of $30 is added after that.",
  "Parking ticket 8821, Elm Street. Pay $65.00 at the counter or by mail.",
  "The repair shop's work is done, and it came to more than we thought. Could you settle the $310 with them?",
  // A renewal of a licence.
  "Your vehicle registration expires 01/31/2027. You can renew online or at any office.",
  // A medical bill.
  "Lakeside Clinic\n\nDate of service: 11/04/2026\nInsurance paid: $210.00\nPatient responsibility: $48.15",
  // ISO and British dates.
  "Balance outstanding: GBP 312.40\nPlease settle on or before 2027-01-15.",
  "Your council tax instalment of £140 will be collected on 1 January 2027.",
  // A table whose cells were joined when the HTML was stripped.
  "Northlight Electric\n\nAmount due$84.20Due dateDec 27, 2026\n\nAccount  1234",
  // A table with one cell a line and odd spaces.
  "Account\u00a0number\n\n  4471 \n \n Total   amount \n\n due \n\n $ 61.07 \n \n  Pay\u00a0by \n\n 27\u00a0December\u00a02026",
  // A forwarded bill.
  "Can you take care of this one?\n\n---------- Forwarded message ----------\nFrom: Harbor Water <billing@harborwater.example>\nSubject: Your water bill\n\n> Your new balance is $45.10.\n> Payment must be received by Jan 9.",
  // A failed card.
  "We were unable to process your payment for the Reader plan. Update your card to keep your access.",
  // A free trial that turns into a charge.
  "Your free trial ends January 3. After that your card will be charged $9.99 a month unless you cancel.",
  // A quote to accept, a colleague's deadline and an invitation.
  "The revised contract is attached. Could you get back to us by 5 pm on Friday with any changes?",
  "Hi,\n\nBy next Wednesday, please send me the figures for the third quarter.\n\nDana",
  "You are invited to our winter dinner. RSVP by December 20 so that we can tell the kitchen.",
  // Insurance, a club, a tuition plan.
  "Your homeowner's policy HO-2210 lapses on January 15 unless the premium is received.",
  "HOA dues for the first quarter are $310. A late charge of $25 applies after the 10th.",
  "Spring tuition: first installment $2,400, January 15; second installment $2,400, March 15.",
  // A jury summons and an enrollment window.
  "You must appear on January 12, 2027 at 8:30 am, courtroom 4. Failure to appear is an offense.",
  "Open enrollment ends December 31. If you make no choice, your current plan carries over.",
  // Money between people, and a last reminder with no date.
  "Your lease ends March 31. Tell us by January 31 if you plan to stay.",
  "Your gas bill of £63.12 is now available. We'll take the money from your bank account on or around 14 January.",
  "Could you review the draft and send comments by EOD Thursday?",
  "Hey, you still owe me $40 for the concert, no rush!",
  "FINAL NOTICE. Your account is 60 days in arrears. Service will be disconnected.",
]

/** None of these asks for anything. */
export const quiet: readonly string[] = [
  // Newsletters and announcements.
  "This week in the garden: how to prune roses in winter, three soups for cold evenings, and a reader's question about moss.\n\nYou receive this because you subscribed. Unsubscribe",
  "The library is open again after the works. Come and see the new reading room, open Monday to Saturday from 9 am to 6 pm.",
  "Release 4.2 is out. It adds dark mode and fixes 12 bugs. Read the full list on our blog.\n\nPrivacy Notice | Terms",
  "Our year in numbers: 1,204 trees planted, 38 volunteers, 9 schools. Thank you for being part of it.",
  // Receipts for what is already paid.
  "Thank you for your payment of $84.20 on December 3, 2026. Your account is up to date.",
  "Receipt from Corner Coffee\nDecember 5, 2026\nTotal: $6.75\nPaid with Visa ending in 0000",
  "Payment received. We have received your payment of $84.20, reference 5521-88. Nothing more is due.",
  "Your refund of $24.99 was issued on 12/10/2026. It can take a few days to show on your card.",
  "Your statement is available. New balance: $0.00. No payment is due.",
  // Orders and parcels.
  "Your order 114-20 has shipped. It arrives on Friday, December 27. Track your parcel.",
  "Good news! Your package was delivered today at 2:14 pm. It was left at the front door.",
  "We've received your order. Order total: $58.00. Estimated delivery: December 27 to 30.",
  "Here are the slides from today's talk. No action needed.",
  "Your appointment is confirmed for January 12 at 3:00 pm with Dr. Lee.",
  // Friends and family.
  "It was so good to see you last week. The kids still talk about the lake. Send my love to everyone!",
  "Ha, that photo! Are you around on Sunday? We thought of going for a walk if the weather holds.",
  "Mum's flight lands at 6 on Thursday, I'll pick her up. See you at dinner.",
  // Sales.
  "Winter sale! 30% off everything, ends by Friday. Shop now and get free shipping over $50.",
  "Last chance: boots from $89 until December 31. Use code SNOW at checkout for an extra discount.",
  "Members get double points this weekend on all fresh fruit. See the deals near you.",
  // Calendar mail and digests.
  "Your day, Thursday December 17\n\n9:00 Stand-up\n11:30 Dentist\n15:00 Call with Priya\n\nNo conflicts.",
  "Accepted: Budget review, Tue Jan 5, 2027 10:00 to 10:30. Priya Shah has accepted this invitation.",
  "Your weekly digest: 4 new posts in Cycling, 2 replies to your comment, 1 new follower.",
  // Automatic mail.
  "New sign-in to your account from Chrome on Linux on December 14. If this was you, there is nothing to do.",
  "Your screen time was down 12% last week, for an average of 3 hours, 5 minutes a day.",
  "Build 5120 passed on main in 4 min 12 s. 2,310 tests, 0 failures.",
  "The water will be off on Elm Street on January 6 from 9 am to noon while we replace a valve. You may notice cloudy water for an hour after that.",
  "Meeting notes, December 8. We agreed on the blue version. Dana showed the new map and Omar talked about the numbers for November.",
]
