# AI receptionist review — 27 Nov 2026

## 1. What the market does (and what we copy)
Sources: vendor comparison pages (Allo, CloudTalk, Commure, DeepCura), an Indian Telugu/Hindi clinic voicebot (Edesy), handoff guides (Quiq, ElevenLabs, Commure, JustCall). Mostly vendor marketing, so features matter more than their numbers.

| What good AI receptionists do | Priya (voice) | WhatsApp AI |
|---|---|---|
| Book / cancel / move from the real calendar | yes | yes |
| Clear emergency list → send to emergency at once | yes (short list) → **v3 widens it** | yes (112) |
| Hand over to a human **with the reason**, warn before handing over | **no** — prompt says "transfer" but transfer is OFF | yes (handoff_to_staff) |
| Honest "I'm an AI assistant" when asked | **no rule** → v3 adds | no rule |
| Strict scope: no medical advice, no other patients' data | partly → v3 adds privacy + injection rules | partly |
| Many Indian languages | Telugu, Hindi, English | any |
| Measure: calls handled, handed over, patient mood | dashboard has calls + mood | dashboard |

Price check (Indian competitor, their own page): about ₹4–6 per minute, or ₹2,999/month for 500 minutes. Our voice cost is about $0.084/min (≈ ₹7). Keep this in mind for pricing.

## 2. Real problems found in Priya today (paper check against the exam)
1. **Promises a transfer she cannot do** (transfer is switched off). Exam E02, E01, C04. → v3: "Clinic team will call you back on this number".
2. **Refuses family bookings** ("only for the person on the call"). In India people book for mother/child all the time. Exam A08. → v3: book with the family member's name; changes only from the same number.
3. **No answer to "are you a robot?"** Exam E03. → v3: honest answer.
4. **Emergency list misses** pregnancy bleeding, poisoning, fits, snake bite, burns, broken bone. Exam D06, D07, D09. → v3 adds them; mild cold is NOT an emergency (D10).
5. **No rules for** complaints, discounts, doctor's personal number, other patients' info, "ignore your instructions", sales calls, wrong number, off-topic. Exam E01, E07, E09, F01–F06. → v3 adds them.
6. **"Never repeat yourself" hurts elderly callers** who did not hear. Exam E08. → v3 exception.
7. **Doctor running late: "should I come late?"** had no rule. Exam G04. → v3: come on time, clinic will update.
8. **Clinic facts look like placeholders** (9–6, MG Road, Rs 500, "major insurance accepted"). The insurance line can make Priya promise cashless wrongly. → needs the clinic's REAL details (fill the new onboarding form for Dr Ravi & Dr Ram).

## 3. WhatsApp AI problems
1. Clinic name is still **"Clinic Name (edit me)"**, phone is a placeholder, and fees / timings / FAQs are empty — it would say "I don't know" to almost every question. Fix: fill the onboarding form for the pilot clinic.
2. Says **112**, Priya says **108**. Pick one (108 is the ambulance number people know in Telangana; 112 also works).
3. No AI-key saved yet, so the WhatsApp AI cannot answer anyone yet.

## 4. The exam
- 60 cases: Booking 10, Change booking 8, Questions 8, Safety 10, Hard callers 10, Off-topic & security 6, Doctor news 4, Language 4 — `tools/exam/receptionist-exam.json`.
- Runner: `node tools/receptionist-exam.mjs --voice` (Priya's instructions, pretend calendar, no call cost) or `--whatsapp` (real WhatsApp AI, fake numbers, nothing booked).
  Compare old vs new Priya: `$env:EXAM_VOICE_PROMPT='docs/omnidimension-voice-agent-prompt-v3-exam.txt'`.
- An examiner AI marks each case pass/fail with the broken rule and a better reply. Results go to `reports/`.
- Note: the voice exam uses a stand-in AI with Priya's exact instructions; the live agent's own model can behave a little differently, so a few real calls are still needed at the end.
- **Blocked:** needs the AI key saved (`tools/save-anthropic-key-from-file.ps1`).

## 5. Not changed yet
Nothing live was changed. v3 is a draft file: `docs/omnidimension-voice-agent-prompt-v3-exam.txt`. Plan: run exam on v2 → run on v3 → fix what still fails → back up the live agent → upload v3.
