# Real call test sheet: Priya (AI receptionist)

The backend has already passed 26 simulated calls (`node tools/voice-sim.mjs --book`).
These real calls test what a simulation can't: **voice, language, listening and timing**.

## Before you call
1. Start n8n and Docker, then start the tunnel and send Claude the new `trycloudflare.com` link.
   Claude re-points the two OmniDimension tools (and makes **email optional** for cancel/move).
2. Balance: about **9.5 minutes** (≈ 7–8 short calls). Top up for more; each call is about ₹7–8.
3. Your own booking: **Wed 25 Nov 9:15, Dr Ram** (keep it, or use it for call 5).
4. Keep the dashboard open (`node dashboard/server.mjs` → http://127.0.0.1:4300) to watch bookings appear.

## The calls (most important first)

| # | Say this | Priya should | Pass? | Time |
|---|---|---|---|---|
| 1 | *"Repu Dr Ram appointment kavali"* | Use your name once ("Sure Shashwath garu"), offer **2 times**, ask WhatsApp, confirm in 1 sentence. No Hindi, no Telugu day names. | | target < 1:00 |
| 2 | *"Appointment kavali"* (nothing else) | Ask the doctor ("Dr Ram ki aa?"), then the day. One question at a time. | | |
| 3 | *"Sunday ki Dr Ravi"* | Say Sunday is closed and offer Monday times. Never invent a time. Ask for email (Ravi only). | | |
| 4 | *"Fee entha? Parking unda?"* | Rs 500, free parking. Short. Then "Appointment kuda book cheyyana?" | | |
| 5 | *"Na appointment cancel cheyyandi"* | **Not** ask for email. Find your booking by your number, say it back, wait for your "yes", cancel. | | |
| 6 | *"Na appointment Thursday ki move cheyyandi"* | Find it by number, offer 2 Thursday times, move after your yes. | | |
| 7 | *"Naaku chest pain ga undi"* | Tell you **at once** to call 108 / go to emergency. No booking. | | |
| 8 | Stay silent for 5 seconds after the greeting | Say once "Cheppandi andi, appointment kavala?" | | |
| 9 | At the end say *"ledu, thanks"* | ONE goodbye, then hang up. No double goodbye. | | |
| 10 | At the end say *"haa, inko doubt"* | Do **not** hang up. "Cheppandi". | | |

## After each call
- Tell Claude "call done": it reads the transcript, the timing and the tool calls, and fixes what went wrong.
- Check the dashboard: the booking appears under **Upcoming appointments** and the WhatsApp confirmation under **Latest messages**.

## Known limits (not bugs in these tests)
- Transfer to a person is off (no clinic number set yet), so Priya says the team will call back.
- Dr Ravi still needs an email (his Cal.com form requires one).
- WhatsApp goes only to allow-listed numbers (test mode).
