# Going live with a real clinic

The goal: patients and clinic staff only ever see **the clinic's name, the clinic's number and "Priya"**.
They never see the names of the tools underneath (voice service, booking calendar, automation, hosting).

## 1. Where the tool names could still show, and the fix

| Where | What a patient/staff member would see today | Fix before go-live |
|---|---|---|
| **Phone number Priya answers on** | The voice service's own number (+91 80…) | Use the **clinic's own number**: either (a) the clinic's mobile/landline **forwards** calls to Priya when busy / not answered / after hours, or (b) import the clinic's own business number (Exotel / Twilio / SIP) into the voice service so Priya answers *on it*. Callers then only ever see the clinic number. |
| **What Priya says** | "Priya, Ravi Ram Clinic" | Already fine. The voice service's name is never spoken. |
| **Links inside WhatsApp messages** ("book a new time here") | A link starting with the booking calendar's web address | Give each clinic a **short link on its own domain**, e.g. `book.raviramclinic.in/ram`, that forwards to the booking page. (Or use the calendar's custom-domain / white-label option on its paid plan.) Then change the doctor's booking link in the settings. |
| **Emails from the booking calendar** (patients who give an email) | The calendar's own confirmation email with its logo, and a **video-call link** | In each doctor's event type: set **Location = In person (clinic address)** (not video), and **turn off the calendar's attendee emails** (WhatsApp already confirms). Hiding the calendar's branding needs its paid plan. |
| **WhatsApp sender** | The test number | Connect the **clinic's own WhatsApp number** (display name = clinic name) after Meta business verification. |
| **Dashboard** | Already shows no tool names | Put it on the clinic's own web address with HTTPS (step 3). |
| **Privacy notice** | Names no tools ("our phone receptionist service", "appointment calendar provider") | Fill in the grievance officer; lawyer check. |

## 2. "Is everything really connected and real-time?" Yes, once it runs on a server

| Event | How fast it reaches the system |
|---|---|
| Someone books / cancels / moves in the calendar (phone, WhatsApp link, walk-in, online) | **Instantly** (calendar webhook → automation). Confirmation WhatsApp within seconds, reminders planned. |
| A call to Priya ends | **Instantly** (voice service post-call webhook): transcript, result, positive/negative, length. |
| Patient replies / taps a WhatsApp button | **Instantly** (WhatsApp webhook). Emergency words alert staff at once. |
| Dashboard | Updates itself **every 20 seconds** (green "Live" badge; turns orange if it cannot refresh). |

**Today this only works while your laptop is on and the tunnel is running.** The tunnel's link also changes every
restart, so the calendar, WhatsApp and voice-service links must be re-pointed each time. A real clinic needs step 3.

## 3. Go-live steps, in order

1. **Server** (Oracle free VM, Mumbai or Hyderabad): Docker, Postgres, n8n, dashboard, Caddy for HTTPS. *(You or a parent create the account and send the server's IP.)*
2. **Domain**, e.g. `frontdesk-app.in` (~₹800/year): `api.` for the automation, `<clinic>.` for each clinic's dashboard, `book.` for booking short-links. Then point the calendar, WhatsApp and voice-service webhooks at it **once**; they never change again.
3. **Clinic details**: real clinic name, phone, address/Maps link, Google review link, doctors' names, working hours (the calendar and Priya must say the same hours), consultation fee.
4. **Clinic's own WhatsApp number**: Meta business verification + display name. Templates approved under it (we resubmit them).
5. **Clinic's phone line → Priya**: call forwarding or number import (section 1), plus a **transfer number** so Priya can pass a caller to reception.
6. **Calendar**: each doctor's event type: in-person location, attendee emails off, phone required, email optional.
7. **Logins**: owner, reception, each doctor (Team page on the dashboard).
8. **Voice service key** saved once (`node tools/save-omnidim-key.mjs`), so the dashboard shows minutes left and past calls.
9. **Backups** every night to a second place (off the server).
10. **Legal**: lawyer-checked privacy notice, grievance officer, data-processing agreement with the clinic.
11. **Switch to LIVE** only after a full test day with staff on the clinic's real numbers.

## 4. What the clinic owner signs off

- The privacy notice and the WhatsApp wording (in their name).
- Working hours, fee, doctors, booking rules (how far ahead, how long a visit is).
- Who gets which login.
