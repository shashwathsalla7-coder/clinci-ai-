// Single source of truth for the WhatsApp message templates (two styles per message).
// `node tools/gen-templates.mjs` writes templates/meta-templates.json AND the catalog block in db/003_seed.sql.
// Rules (checked by the DB tests): {{n}} numbered in order of appearance, never at the start/end, never adjacent,
// no medical content, body <= 1024 chars. variable_names map {{1}}, {{2}}, ... to fields filled per clinic/patient.
const EX = { patient_first_name: 'Asha', doctor_name: 'Dr Ravi', clinic_name: 'Sunrise Clinic', appointment_date: 'Mon, 10 Nov 2026',
  appointment_time: '10:30 AM', clinic_maps_link: 'https://maps.app.goo.gl/SunriseClinic', clinic_phone: '+91 80 1234 5678',
  feedback_link: 'https://example.com/feedback', followup_due_date: 'Mon, 24 Nov 2026', booking_link: 'https://cal.com/sunrise-clinic/dr-ravi',
  call_count: '2', call_list: '1) Asha, +91 98765 43210, Dr Ravi, due Mon 24 Nov | 2) Kiran, +91 98765 11111, Dr Ravi, due Tue 25 Nov',
  delay_minutes: '30', reschedule_link: 'https://cal.com/reschedule/abc123', help_count: '2', help_list: '1) Asha, +919876543210, 7:05 PM: "Can I bring my mother to the same appointment?" | 2) Kiran, +919876511111, 7:40 PM: "Is parking available near the clinic?"' };
const EX_RESCHED = { ...EX, appointment_date: 'Wed, 12 Nov 2026', appointment_time: '4:00 PM' };

const STOP = 'Reply STOP to unsubscribe.';
const P = 'professional', F = 'friendly';

// [message_type, style, category, variable_names, body, examples?]
const DEFS = [
  ['appointment_confirmation', P, 'UTILITY', ['patient_first_name', 'doctor_name', 'clinic_name', 'appointment_date', 'appointment_time', 'clinic_maps_link', 'clinic_phone'],
   `Dear {{1}},\n\nYour appointment has been *confirmed*.\n\n*Doctor:* {{2}}\n*Clinic:* {{3}}\n*Date:* {{4}}\n*Time:* {{5}}\n*Directions:* {{6}}\n\nPlease arrive 10 minutes early. To reschedule or cancel, call {{7}}.\n\n${STOP}`],
  ['appointment_confirmation', F, 'UTILITY', ['patient_first_name', 'doctor_name', 'clinic_name', 'appointment_date', 'appointment_time', 'clinic_maps_link', 'clinic_phone'],
   `Hello {{1}},\n\nYour appointment is *confirmed* ✅\n\n👨‍⚕️ *Doctor:* {{2}}\n🏥 *Clinic:* {{3}}\n📅 *Date:* {{4}}\n🕐 *Time:* {{5}}\n📍 *Directions:* {{6}}\n\nPlease arrive 10 minutes early. To reschedule or cancel, call {{7}}.\n\n${STOP}`],

  ['appointment_reminder_24h', P, 'UTILITY', ['patient_first_name', 'doctor_name', 'clinic_name', 'appointment_date', 'appointment_time', 'clinic_maps_link', 'clinic_phone'],
   `Dear {{1}},\n\nThis is a reminder of your *upcoming appointment*.\n\n*Doctor:* {{2}}\n*Clinic:* {{3}}\n*Date:* {{4}}\n*Time:* {{5}}\n*Directions:* {{6}}\n\nIf you are unable to attend, please call {{7}} so the slot can be offered to another patient.\n\n${STOP}`],
  ['appointment_reminder_24h', F, 'UTILITY', ['patient_first_name', 'doctor_name', 'clinic_name', 'appointment_date', 'appointment_time', 'clinic_maps_link', 'clinic_phone'],
   `Hello {{1}},\n\nA friendly reminder of your upcoming appointment ⏰\n\n👨‍⚕️ *Doctor:* {{2}}\n🏥 *Clinic:* {{3}}\n📅 *Date:* {{4}}\n🕐 *Time:* {{5}}\n📍 *Directions:* {{6}}\n\nCan't make it? Please call {{7}} so we can offer your slot to another patient.\n\n${STOP}`],

  ['appointment_reminder_2h', P, 'UTILITY', ['patient_first_name', 'doctor_name', 'clinic_name', 'appointment_time', 'clinic_phone'],
   `Dear {{1}},\n\nYour appointment is *today*.\n\n*Doctor:* {{2}}\n*Clinic:* {{3}}\n*Time:* {{4}}\n\nPlease arrive a few minutes early. If you are running late, call {{5}}.\n\n${STOP}`],
  ['appointment_reminder_2h', F, 'UTILITY', ['patient_first_name', 'doctor_name', 'clinic_name', 'appointment_time', 'clinic_phone'],
   `Hello {{1}},\n\nSee you soon! Your appointment is *today* 🗓️\n\n👨‍⚕️ *Doctor:* {{2}}\n🏥 *Clinic:* {{3}}\n🕐 *Time:* {{4}}\n\nPlease arrive a few minutes early. Running late? Call {{5}}.\n\n${STOP}`],

  ['appointment_cancelled', P, 'UTILITY', ['patient_first_name', 'doctor_name', 'clinic_name', 'appointment_date', 'appointment_time', 'clinic_phone'],
   `Dear {{1}},\n\nYour appointment has been *cancelled*.\n\n*Doctor:* {{2}}\n*Clinic:* {{3}}\n*Date:* {{4}}\n*Time:* {{5}}\n\nTo book a new appointment, please call {{6}}.\n\n${STOP}`],
  ['appointment_cancelled', F, 'UTILITY', ['patient_first_name', 'doctor_name', 'clinic_name', 'appointment_date', 'appointment_time', 'clinic_phone'],
   `Hello {{1}},\n\nYour appointment has been *cancelled* ❌\n\n👨‍⚕️ *Doctor:* {{2}}\n🏥 *Clinic:* {{3}}\n📅 *Date:* {{4}}\n🕐 *Time:* {{5}}\n\nWould you like a new time? Call us on {{6}} and we'll be happy to help.\n\n${STOP}`],

  ['appointment_rescheduled', P, 'UTILITY', ['patient_first_name', 'doctor_name', 'clinic_name', 'appointment_date', 'appointment_time', 'clinic_phone'],
   `Dear {{1}},\n\nYour appointment has been *rescheduled*.\n\n*Doctor:* {{2}}\n*Clinic:* {{3}}\n*New date:* {{4}}\n*New time:* {{5}}\n\nYour previous slot is no longer booked. For any questions, call {{6}}.\n\n${STOP}`, EX_RESCHED],
  ['appointment_rescheduled', F, 'UTILITY', ['patient_first_name', 'doctor_name', 'clinic_name', 'appointment_date', 'appointment_time', 'clinic_phone'],
   `Hello {{1}},\n\nYour appointment has been *rescheduled* 🔄\n\n👨‍⚕️ *Doctor:* {{2}}\n🏥 *Clinic:* {{3}}\n📅 *New date:* {{4}}\n🕐 *New time:* {{5}}\n\nYour earlier slot is no longer booked. Questions? Call {{6}}.\n\n${STOP}`, EX_RESCHED],

  ['post_visit_followup', P, 'UTILITY', ['patient_first_name', 'clinic_name', 'doctor_name', 'clinic_phone'],
   `Dear {{1}},\n\nThank you for visiting {{2}} for your appointment with {{3}}.\n\nIf you have any questions about your visit or need a follow-up appointment, please call {{4}}.\n\n${STOP}`],
  ['post_visit_followup', F, 'UTILITY', ['patient_first_name', 'clinic_name', 'doctor_name', 'clinic_phone'],
   `Hello {{1}},\n\nThank you for visiting {{2}} 🙏 We hope your appointment with {{3}} went well.\n\nIf you have any questions about your visit or need a follow-up appointment, call us on {{4}}.\n\n${STOP}`],

  ['feedback_request', P, 'MARKETING', ['patient_first_name', 'clinic_name', 'feedback_link'],
   `Dear {{1}},\n\nThank you for choosing {{2}}.\n\nWe would value your feedback on your recent visit. It takes less than a minute:\n{{3}}\n\n${STOP}`],
  ['feedback_request', F, 'MARKETING', ['patient_first_name', 'clinic_name', 'feedback_link'],
   `Hello {{1}},\n\nThank you for choosing {{2}} 💙\n\nHow was your visit? Your feedback helps us care for you better, and it takes less than a minute:\n👉 {{3}}\n\n${STOP}`],
];

// Reminder templates WITH quick-reply buttons (2026-11-14). Same message_type as above: a clinic gets the
// button version once Meta approves it (and reply_buttons.enabled), otherwise the plain one keeps working.
// Button "action" goes into the payload as ACTION:<appointment_id>; WA-05 acts on exactly that appointment.
const BTN = [{ text: 'Confirm', action: 'CONFIRM' }, { text: 'Reschedule', action: 'RESCHEDULE' }, { text: 'Cancel', action: 'CANCEL' }];
const BTN_DEFS = [
  ['appointment_reminder_24h', P, 'UTILITY', ['patient_first_name', 'doctor_name', 'clinic_name', 'appointment_date', 'appointment_time', 'clinic_maps_link', 'clinic_phone'],
   `Dear {{1}},

This is a reminder of your *upcoming appointment*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Date:* {{4}}
*Time:* {{5}}
*Directions:* {{6}}

Please tap *Confirm* if you will attend. Tap *Reschedule* to choose another time or *Cancel* if you cannot come. For help, call {{7}}.

${STOP}`],
  ['appointment_reminder_24h', F, 'UTILITY', ['patient_first_name', 'doctor_name', 'clinic_name', 'appointment_date', 'appointment_time', 'clinic_maps_link', 'clinic_phone'],
   `Hello {{1}},

A friendly reminder of your upcoming appointment ⏰

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
📅 *Date:* {{4}}
🕐 *Time:* {{5}}
📍 *Directions:* {{6}}

Will you be there? Tap *Confirm* ✅, or *Reschedule* / *Cancel* below. Need help? Call {{7}}.

${STOP}`],
  ['appointment_reminder_2h', P, 'UTILITY', ['patient_first_name', 'doctor_name', 'clinic_name', 'appointment_time', 'clinic_phone'],
   `Dear {{1}},

Your appointment is *today*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Time:* {{4}}

Please tap *Confirm* if you are coming. If your plans have changed, tap *Reschedule* or *Cancel*. For help, call {{5}}.

${STOP}`],
  ['appointment_reminder_2h', F, 'UTILITY', ['patient_first_name', 'doctor_name', 'clinic_name', 'appointment_time', 'clinic_phone'],
   `Hello {{1}},

See you soon! Your appointment is *today* 🗓️

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
🕐 *Time:* {{4}}

On your way? Tap *Confirm* ✅. Plans changed? Tap *Reschedule* or *Cancel*. Need help? Call {{5}}.

${STOP}`],
];

// FOLLOW-UP TRACKING (2026-11-19). The post-visit message asks WHEN the doctor wants to see the patient again;
// the tap records the follow-up (payload FU_*:<appointment_id>). Then at most 2 reminders, each with a way out.
// Reception gets one daily call list of patients who still have not booked. No medical content anywhere.
const FU_BTN = [{ text: '1 week', action: 'FU_WEEK' }, { text: '2 weeks', action: 'FU_TWO_WEEKS' }, { text: '1 month', action: 'FU_MONTH' },
                { text: '3 months', action: 'FU_THREE_MONTHS' }, { text: 'No visit needed', action: 'FU_NONE' }];
const FU_STOP_BTN = [{ text: 'No visit needed', action: 'FU_NONE' }];
const FU_VARS = ['patient_first_name', 'doctor_name', 'followup_due_date', 'clinic_name', 'booking_link', 'clinic_phone'];
const FOLLOWUP_DEFS = [
  // _btn_v2 (2026-11-20): the follow-up QUESTION is the point of this message, so it is bold, on its own line, and asks
  // "when" (answered by a button). The first _btn version stays approved at Meta and is used only until v2 is approved.
  ['post_visit_followup', P, 'UTILITY', ['patient_first_name', 'clinic_name', 'doctor_name', 'clinic_phone'], FU_BTN, '_btn_v2',
   `Dear {{1}},

Thank you for visiting {{2}}.

*When did {{3}} ask you to come back for your follow-up visit?*

Tap an option below 👇 and we will remind you before the date, so you don't miss it. If no follow-up visit is needed, tap *No visit needed*.

For any questions, call {{4}}.

${STOP}`],
  ['post_visit_followup', F, 'UTILITY', ['patient_first_name', 'clinic_name', 'doctor_name', 'clinic_phone'], FU_BTN, '_btn_v2',
   `Hello {{1}} 🙏 Thank you for visiting {{2}}.

📅 *When should you come back to see {{3}}?*

Tap below and we'll remind you before your follow-up visit, so you never miss it. Not needed? Tap *No visit needed*.

Questions? Call us on {{4}}.

${STOP}`],
  ['followup_reminder', P, 'UTILITY', FU_VARS, FU_STOP_BTN, '',
   `Dear {{1}},

{{2}} asked you to come back for a follow-up visit around *{{3}}* at {{4}}.

Please book a time that suits you here: {{5}}

You can also call {{6}}. If you no longer need this visit, tap *No visit needed*.

${STOP}`],
  ['followup_reminder', F, 'UTILITY', FU_VARS, FU_STOP_BTN, '',
   `Hello {{1}},

A quick reminder 🗓️ {{2}} asked you to come back for a follow-up visit around *{{3}}* at {{4}}.

📅 Book a time that suits you: {{5}}

Or call us on {{6}}. No longer needed? Tap *No visit needed*.

${STOP}`],
  ['followup_last_call', P, 'UTILITY', FU_VARS, FU_STOP_BTN, '',
   `Dear {{1}},

Your follow-up visit with {{2}} was due around *{{3}}* at {{4}}, and we have not seen a booking yet.

Please book a time here: {{5}}

Or call {{6}}. If you no longer need this visit, tap *No visit needed*. This is our last reminder.

${STOP}`],
  // _v2 (2026-11-20): Meta classed the first friendly version ("We missed you! 😊") as MARKETING. This wording is a
  // plain care reminder about the visit the doctor asked for.
  ['followup_last_call', F, 'UTILITY', FU_VARS, FU_STOP_BTN, '_v2',
   `Hello {{1}},

Just a reminder 🗓️ Your follow-up visit with {{2}} was due around *{{3}}* at {{4}}.

📅 Book a time that suits you: {{5}}

Or call us on {{6}}. No longer needed? Tap *No visit needed*. This is the last reminder for this visit.

${STOP}`],
  // To the clinic's OWN reception number (not a patient): the daily list of follow-ups to call.
  ['staff_call_list', P, 'UTILITY', ['clinic_name', 'call_count', 'call_list'], [], '',
   `Good morning, {{1}} team.

Patients to call today: {{2}}. They were asked to come back for a follow-up visit, received our WhatsApp reminders, and have not booked yet:

{{3}}

This list is sent automatically once a day.`],
  // To the clinic's OWN reception number: patients whose WhatsApp message needs a person (checked every 10 min,
  // never at night). The patient was told the team will call them back.
  ['staff_patient_needs_help', P, 'UTILITY', ['clinic_name', 'help_count', 'help_list'], [], '',
   `Hello {{1}} team.

Patients waiting for a call back: {{2}}. Their WhatsApp message needs a person:

{{3}}

Please call them back soon. They were told the clinic team will call them. This message is sent automatically.`],
  // Doctor away (2026-11-24): the doctor had to leave urgently; the clinic cancelled the visit (WA-24). Replaces the
  // plain "cancelled" message for these patients: says sorry, says why in general words, gives a link to rebook.
  ['doctor_unavailable', P, 'UTILITY', ['patient_first_name', 'doctor_name', 'appointment_date', 'appointment_time', 'booking_link', 'clinic_phone'], [], '',
   `Dear {{1}},

We are sorry. {{2}} is not available because of an urgent reason, so your appointment on *{{3}}* at *{{4}}* has been cancelled.

Please choose a new time here: {{5}}

Or call us on {{6}}. You can also reply to this message and our team will call you back.

${STOP}`],
  // 2026-11-25: running late (dashboard "Doctor running late"), clinic closed (Doctor away for ALL doctors),
  // missed appointment (staff mark a no-show).
  ['doctor_running_late', P, 'UTILITY', ['patient_first_name', 'doctor_name', 'delay_minutes', 'appointment_time', 'reschedule_link'], [], '',
   `Dear {{1}},

{{2}} is running about *{{3}} minutes* late today, so your appointment at *{{4}}* will start a little later.

You can still come as planned. If the new time does not suit you, choose another time here: {{5}}

We are sorry for the wait.

${STOP}`],
  ['doctor_running_late', F, 'UTILITY', ['patient_first_name', 'doctor_name', 'delay_minutes', 'appointment_time', 'reschedule_link'], [], '',
   `Hello {{1}},

Quick update ⏰ {{2}} is running about *{{3}} minutes* late today, so your appointment at *{{4}}* will start a little later.

You can still come as planned. If that does not suit you, pick another time here: {{5}}

Sorry for the wait 🙏

${STOP}`],
  ['clinic_closed', P, 'UTILITY', ['patient_first_name', 'clinic_name', 'appointment_date', 'appointment_time', 'booking_link', 'clinic_phone'], [], '',
   `Dear {{1}},

We are sorry. {{2}} is closed on *{{3}}* because of an unexpected reason, so your appointment at *{{4}}* has been cancelled.

Please choose a new time here: {{5}}

Or call us on {{6}}. You can also reply to this message and our team will call you back.

${STOP}`],
  ['clinic_closed', F, 'UTILITY', ['patient_first_name', 'clinic_name', 'appointment_date', 'appointment_time', 'booking_link', 'clinic_phone'], [], '',
   `Hello {{1}},

We are very sorry 🙏 {{2}} is closed on *{{3}}* because of an unexpected reason, so your appointment at *{{4}}* has been cancelled.

📅 Please pick a new time here: {{5}}

Or call us on {{6}}. You can also reply here and our team will call you back.

${STOP}`],
  ['appointment_missed', P, 'UTILITY', ['patient_first_name', 'doctor_name', 'appointment_time', 'booking_link', 'clinic_phone'], [], '',
   `Dear {{1}},

We missed you at your appointment with {{2}} today at {{3}}.

If you still need a visit, please book a new time here: {{4}}

Or call us on {{5}}.

${STOP}`],
  ['appointment_missed', F, 'UTILITY', ['patient_first_name', 'doctor_name', 'appointment_time', 'booking_link', 'clinic_phone'], [], '',
   `Hello {{1}},

We missed you at your appointment with {{2}} today at {{3}}.

📅 If you still need a visit, book a new time here: {{4}}

Or call us on {{5}}. Take care 🙏

${STOP}`],
  ['doctor_unavailable', F, 'UTILITY', ['patient_first_name', 'doctor_name', 'appointment_date', 'appointment_time', 'booking_link', 'clinic_phone'], [], '',
   `Hello {{1}},

We are very sorry 🙏 {{2}} had to leave because of an urgent reason, so your appointment on *{{3}}* at *{{4}}* has been cancelled.

📅 Please pick a new time here: {{5}}

Or call us on {{6}}. You can also reply here and our team will call you back.

${STOP}`],
];

export const TEMPLATES = [
  ...DEFS.map(([message_type, style, category, variable_names, body_text, ex = EX]) => ({
    message_type, style, category, language: 'en', template_name: `${message_type}_${style}`,
    variable_names, variable_examples: variable_names.map((v) => ex[v]), body_text, buttons: [],
  })),
  ...BTN_DEFS.map(([message_type, style, category, variable_names, body_text]) => ({
    message_type, style, category, language: 'en', template_name: `${message_type}_${style}_btn`,
    variable_names, variable_examples: variable_names.map((v) => EX[v]), body_text, buttons: BTN,
  })),
  ...FOLLOWUP_DEFS.map(([message_type, style, category, variable_names, buttons, suffix, body_text]) => ({
    message_type, style, category, language: 'en', template_name: `${message_type}_${style}${suffix}`,
    variable_names, variable_examples: variable_names.map((v) => EX[v]), body_text, buttons,
  })),
];
export const STYLES = [P, F];
