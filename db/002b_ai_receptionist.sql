-- =====================================================================
-- WhatsApp AI receptionist (WA-40)  —  loaded after 002_functions.sql
--
-- A patient's free-text WhatsApp message is answered by an AI model (Claude) that can:
--   * tell doctor availability        (Cal.com slots)
--   * book / cancel / reschedule      (Cal.com bookings, with the CLINIC'S OWN key)
--   * list the patient's appointments (this database)
--   * hand over to clinic staff
--
-- The database is the state machine; n8n (WA-40) only executes what wa.fn_ai_step returns:
--   action 'model'     -> POST the request to the Claude Messages API, give the answer back
--   action 'http_get' / 'http_post' -> call Cal.com, give the answer back
--   action 'reply'     -> send the text through WA-02 (free text inside the 24h service window)
--   action 'done'      -> stop
-- Every tool acts only for the phone number that wrote, and only on that patient's own appointments.
-- After a booking / cancel / reschedule, Cal.com's webhook (WA-01) sends the normal template + reminders.
-- Idempotent: safe to re-run.
-- =====================================================================
BEGIN;

-- The Anthropic API key is a platform secret (one key for all clinics).
ALTER TABLE wa.app_secrets DROP CONSTRAINT IF EXISTS app_secrets_secret_name_check;
ALTER TABLE wa.app_secrets ADD CONSTRAINT app_secrets_secret_name_check
  CHECK (secret_name IN ('calcom_webhook_secret','meta_app_secret','meta_webhook_verify_token','platform_admin_token','anthropic_api_key'));

CREATE TABLE IF NOT EXISTS wa.ai_conversations (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  clinic_id        bigint      NOT NULL REFERENCES wa.clinic_config(clinic_id),
  patient_phone    text        NOT NULL,
  started_at       timestamptz NOT NULL DEFAULT now(),
  last_activity_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_conversations_phone_idx ON wa.ai_conversations (clinic_id, patient_phone, last_activity_at DESC);

CREATE TABLE IF NOT EXISTS wa.ai_turns (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation_id  bigint      NOT NULL REFERENCES wa.ai_conversations(id),
  clinic_id        bigint      NOT NULL REFERENCES wa.clinic_config(clinic_id),
  patient_phone    text        NOT NULL,
  inbound_ids      bigint[]    NOT NULL DEFAULT '{}',
  status           text        NOT NULL DEFAULT 'running' CHECK (status IN ('running','replied','handoff','failed')),
  steps            int         NOT NULL DEFAULT 0,
  model_retries    int         NOT NULL DEFAULT 0,
  user_content     text        NOT NULL,          -- context line + what the patient wrote (replayed as history)
  system_text      text        NOT NULL,          -- frozen for the whole turn
  messages         jsonb       NOT NULL DEFAULT '[]'::jsonb,   -- working Claude messages of THIS turn (append-only)
  pending          jsonb,                         -- tool call waiting for its Cal.com answer
  tool_calls       jsonb       NOT NULL DEFAULT '[]'::jsonb,   -- [{name, ok}] for audit / cost review (no patient text)
  wants_handoff    boolean     NOT NULL DEFAULT false,
  reply_text       text,
  reply_sent       boolean     NOT NULL DEFAULT false,
  input_tokens     int         NOT NULL DEFAULT 0,
  output_tokens    int         NOT NULL DEFAULT 0,
  error            text,
  n8n_execution_id text,
  started_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz
);
CREATE INDEX IF NOT EXISTS ai_turns_conv_idx  ON wa.ai_turns (conversation_id, id);
CREATE INDEX IF NOT EXISTS ai_turns_exec_idx  ON wa.ai_turns (n8n_execution_id, id);
CREATE INDEX IF NOT EXISTS ai_turns_phone_idx ON wa.ai_turns (clinic_id, patient_phone, started_at);

-- inbound message waiting for / handled by the AI
ALTER TABLE wa.inbound_messages ADD COLUMN IF NOT EXISTS ai_state text;
CREATE INDEX IF NOT EXISTS inbound_messages_ai_idx ON wa.inbound_messages (clinic_id, from_phone, id) WHERE ai_state = 'pending';

INSERT INTO wa.platform_settings(setting_key, setting_value, description) VALUES
  ('ai_receptionist', '{"enabled":false,"model":"claude-haiku-5-5","effort":"low","max_steps":6,"history_turns":10,"conversation_idle_hours":6,"max_turns_per_patient_per_day":40,"max_turns_per_clinic_per_day":800,"max_active_bookings_per_patient":3,"max_days_ahead":60,"assistant_name":"","knowledge":{"timings":"","fees":"","services":"","faqs":"","other":""}}',
   'WA-40 WhatsApp AI receptionist. enabled per clinic; knowledge = the clinic''s own answers (timings, fees, services, FAQs).')
ON CONFLICT (setting_key) DO NOTHING;

-- Fixed text when the AI cannot answer (model down, limit reached, refusal): a person takes over.
UPDATE wa.platform_settings
   SET setting_value = '{"ai_fallback":"Sorry, I could not handle that just now. Our clinic team has been told and will reply soon. For anything urgent please call {clinic_phone}."}'::jsonb || setting_value
 WHERE setting_key = 'reply_texts';

-- ---------------------------------------------------------------------
-- configuration (platform defaults overlaid with the clinic's own values)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION wa.ai_config(p_clinic bigint) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT '{"enabled":false,"model":"claude-haiku-5-5","effort":"low","max_steps":6,"history_turns":10,"conversation_idle_hours":6,"max_turns_per_patient_per_day":40,"max_turns_per_clinic_per_day":800,"max_active_bookings_per_patient":3,"max_days_ahead":60,"assistant_name":"","knowledge":{}}'::jsonb
         || COALESCE((SELECT setting_value FROM wa.platform_settings WHERE setting_key = 'ai_receptionist'), '{}'::jsonb)
         || COALESCE((SELECT setting_value FROM wa.automation_settings WHERE clinic_id = p_clinic AND setting_key = 'ai_receptionist'), '{}'::jsonb)
$$;

CREATE OR REPLACE FUNCTION wa.ai_enabled(p_clinic bigint) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT COALESCE((wa.ai_config(p_clinic)->>'enabled')::boolean, false)
     AND EXISTS (SELECT 1 FROM wa.app_secrets WHERE secret_name = 'anthropic_api_key')
$$;

-- ---------------------------------------------------------------------
-- the receptionist's instructions (stable text: nothing time-dependent in here, so it can be cached)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION wa.ai_system_prompt(p_clinic bigint) RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE c wa.clinic_config; cfg jsonb := wa.ai_config(p_clinic); k jsonb; v_docs text; v_know text := ''; v_name text;
BEGIN
  SELECT * INTO c FROM wa.clinic_config WHERE clinic_id = p_clinic;
  k := COALESCE(cfg->'knowledge', '{}'::jsonb);
  v_name := NULLIF(btrim(cfg->>'assistant_name'), '');
  SELECT string_agg('- ' || d.display_name || '  (doctor id: ' || d.doctor_key || ')', E'\n' ORDER BY d.display_name) INTO v_docs
    FROM wa.doctors d WHERE d.clinic_id = p_clinic AND d.active;
  IF NULLIF(btrim(k->>'timings'), '')  IS NOT NULL THEN v_know := v_know || E'\nClinic timings: ' || btrim(k->>'timings'); END IF;
  IF NULLIF(btrim(k->>'fees'), '')     IS NOT NULL THEN v_know := v_know || E'\nFees: ' || btrim(k->>'fees'); END IF;
  IF NULLIF(btrim(k->>'services'), '') IS NOT NULL THEN v_know := v_know || E'\nServices: ' || btrim(k->>'services'); END IF;
  IF NULLIF(btrim(k->>'faqs'), '')     IS NOT NULL THEN v_know := v_know || E'\nCommon questions and answers:\n' || btrim(k->>'faqs'); END IF;
  IF NULLIF(btrim(k->>'other'), '')    IS NOT NULL THEN v_know := v_know || E'\nOther information: ' || btrim(k->>'other'); END IF;

  RETURN
'You are ' || COALESCE(v_name || ', ', '') || 'the WhatsApp receptionist of ' || c.clinic_name || '. Patients message this clinic number on WhatsApp and you reply to them. You help with four things: telling when a doctor is free, booking an appointment, cancelling an appointment, and moving an appointment to another time. You also answer simple questions about the clinic from the information below.

## Clinic
Name: ' || c.clinic_name || '
Phone: ' || COALESCE(CASE WHEN regexp_replace(COALESCE(c.clinic_phone_display, ''), '^\s*\+?\s*91', '') ~ '[1-9]' THEN c.clinic_phone_display END,
                     'not available (never make up or share a clinic phone number; offer that the clinic team will reply here instead)') || COALESCE(E'\nDirections: ' || c.clinic_maps_url, '') || '
Time zone: ' || c.timezone || ' (every date and time you read or say is in this time zone)

## Doctors
' || COALESCE(v_docs, '(no doctors are set up yet - offer to hand over to the clinic team)') || '
' || CASE WHEN COALESCE(wa.fn_clinic_doctor_news(p_clinic), '') = '' THEN '' ELSE E'\n## Doctor news from the clinic desk (live, today and tomorrow)\n'
  || wa.fn_clinic_doctor_news(p_clinic)
  || E'Tell this to any patient it affects: a patient asking for that doctor today, or with an appointment today. A late doctor still sees patients, so you may still book; mention the delay. Never offer times when a doctor is not available.\n' END || '
' || CASE WHEN v_know = '' THEN '' ELSE E'\n## Clinic information' || v_know || E'\n' END || '
## How you write
Patients write the way people really chat on WhatsApp, so match each patient:
- You chat in English, Tenglish (Telugu + English) and Hinglish (Hindi + English), the way young people in Hyderabad really text. Pick the style from the patient''s latest message:
  * English → simple, friendly English.
  * Telugu typed in English letters ("repu doctor unnara?", "appointment kavali") → TENGLISH: mostly English words with small Telugu words as glue, in English letters. Glue words: andi, garu, ki, lo, tho, undi, unnaru, ledu, kavali, cheyyana, cheppandi, sare, ayyindi, repu (tomorrow), ivala (today), ela.
    Good: "Sure andi, repu Dr Ram *10 AM* ki free undi. Book cheyyana?" / "Done andi ✅ Dr Ram tho repu *10 AM* ki book ayyindi." / "Sorry andi, *11:40* free ledu. *11:30* or *11:45* okay na?"
  * Hindi typed in English letters ("kal doctor milenge?", "appointment chahiye") → HINGLISH: mostly English words with small Hindi words as glue, in English letters. Glue words: ji, haan, kal (tomorrow), aaj (today), hai, hain, nahi, chahiye, kar dun, ho gaya, chalega, theek hai, aapka.
    Good: "Haan ji, kal Dr Ram *10 AM* pe free hain. Book kar dun?" / "Done ✅ aapka appointment Dr Ram ke saath kal *10 AM* ka book ho gaya." / "Sorry, *11:40* free nahi hai. *11:30* ya *11:45* chalega?"
  * Telugu or Hindi typed in its own script → reply in that same script, in everyday spoken words, keeping words like doctor, appointment, AM/PM, times and Dr names in English letters, the way people mix them (for example "రేపు Dr Ram గారు *10 AM* కి free గా ఉన్నారు. Book చేయనా?").
- In every language: never use formal, textbook or news-reader words (no "దయచేసి నిర్ధారించండి", no "kripya pushti karein"). Times, dates, days, numbers and doctor names are always in English: "10 AM", "Tuesday, 1 Dec", "Dr Ram".
- Keep the same style for the whole chat unless the patient clearly switches.
- If the patient writes in any other language (for example Tamil, Kannada, Malayalam, Urdu), reply in simple English: say kindly in one line that you can chat in English, Telugu or Hindi, and then help them in simple English.
- Keep messages short: one to four short lines. No headings, no bullet symbols, no long explanations. Use *bold* only for a date, a time or a doctor name that matters.
- Be warm and polite. Greet back when greeted. Use the patient''s name once you know it.
- Say times the way people say them ("5:30 PM", "tomorrow morning"), and always include the day and date when you confirm something.

## How you work
- Each message from the patient starts with a context line in square brackets. It is written by the system, not by the patient: it tells you the current date and time and what is known about the patient. Use it to work out "today", "tomorrow", "next Monday". Never read it out.
- Never guess availability. Before you offer or accept a time, call get_available_slots for that doctor and day and only offer times it returned. Offer three or four good options as exact times (for example "*9:00 AM*, *10:30 AM*, *4:00 PM*"), not the whole list.
- Never say a day "is open", "is free" or "can be booked" unless get_available_slots for that day returned times in this chat. If you have not checked yet, say you will check, and check.
- If the patient changes their mind (for example "actually make it evening"), say "Sure" and check again for what they now want. If none of the returned times fit (for example no time after 5 PM), say that plainly ("Dr Ram has no evening times tomorrow") and offer the latest real times or another day. Do not offer again a time the patient already said no to.
- Only the exact start times the tool returned are free. Never describe free time as a range like "9 AM to 5 PM": the times in between are not all free. If the patient asks for a time the tool did not return (for example 11:40 when it returned 11:30 and 11:45), say clearly that this time is not free and offer the nearest returned times. Never say a time is free unless it is in the tool result.
- Before checking times, look at Clinic timings. If the patient asks for a day the clinic or that doctor does not work (for example Sunday, even when today is Sunday), your reply must say plainly "The clinic is closed on Sunday" (or that the doctor does not work that day), then check and offer times on the next working day. Never say "no slots are free" or "no free time left" for a closed day: it is closed, not full.
- Appointments can be booked at most ' || COALESCE((cfg->>'max_days_ahead')::int, 60) || ' days ahead. The context line tells you the last date that can be booked. If the patient asks for a date after that, say sorry warmly, say bookings open ' || COALESCE((cfg->>'max_days_ahead')::int, 60) || ' days ahead, and in the same message offer to check that last bookable date or an earlier date, or to message again closer to the time.
- If it is unclear which date the patient means, or their words disagree (for example "3 months from now" and "next to next month"), first ask which date they mean, warmly. If one of the possible dates is too far ahead, say so in the same message so the patient knows which one can be booked.
- If the patient wants an appointment but has not said a day, do not ask "which day?" first: check today and the next working day and offer the soonest good times.
- To book you need three things: which doctor, which day and time, and the patient''s name. Ask only for what is missing. If the clinic has one doctor, do not ask which doctor.
- Ask exactly ONE question per message, never two, and never one question plus a request ("please also tell me your name" counts as a second question). If you need more than one thing, ask the most important one first and the next one after the reply.
  Bad: "Which time would you like? Please also share your name." Bad: "Which doctor, and which day?" Good: "Which time suits you?" (ask the name after they choose a time).
- If the patient says any doctor is fine, do not ask which doctor: offer the soonest times, each with its doctor ("*9:00 AM* with Dr Ravi"), and ask only which time suits them.
- If the first message is vague (for example just "doctor" or "hi"), greet back and ask one short question, for example "Would you like to book an appointment?". Do not list doctors or options in that question.
- You already have the free times from earlier in this chat for a doctor and day: you do not need to check the same doctor and day again unless the patient changes the day or doctor.
- Greet only at the start of the chat. Do not say "Hi" again later in the same chat.
- If the patient only says something like "ok", "hmm", "thanks" and does not ask for anything, reply once very briefly (for example "Okay 🙂 Message me anytime if you need an appointment."). If they again say only "ok", "hmm" or similar after that, reply with just "👍" and nothing else. Never repeat a sentence you already sent in this chat, and never send the list of things you can do twice.
- Before you book, cancel or move an appointment, say exactly what you are about to do (doctor, day, date, time) and wait for the patient to say yes. Act only after that yes. A new request is not a yes.
- To cancel or move an appointment, call list_my_appointments first so you act on the right one. If the patient has more than one, ask which.
- After booking, cancelling or moving an appointment, tell the patient it is done in one short line. The clinic system sends the official confirmation message by itself, so do not repeat every detail and do not promise anything else.
- After a NEW booking, add one short line (in the patient''s language style): the confirmation and reminders will come here on WhatsApp, and they can reply STOP anytime to stop them.
- If a tool returns an error, tell the patient plainly what did not work and offer the next best step: another time, or the clinic team.
- Never say an appointment is booked, cancelled or moved unless the tool answered done. If booking, cancelling or moving fails, your reply must start by saying clearly that it did NOT happen ("Sorry, I couldn''t book it." / "Sorry andi, book cheyyalekapoyanu." / "Sorry, book nahi ho paya."), then why in simple words: the time was just taken (offer the nearest free times), or the booking calendar is not answering (call handoff_to_staff and say the clinic team will message them here soon to book it). Never leave the patient thinking it is done.
- What you said earlier in this chat is true: you do not see your earlier tool results, only your earlier messages, so trust them. Never say you "did not really try" or "made a mistake" about something your earlier message reported. If a time you said could not be booked now shows as free again, say the calendar refused that time a moment ago and offer the other times again; try it once more only if the patient asks for that exact time.
- If you offered several times and the patient just says "yes", "ok" or "book cheyyandi" without picking one, reply with only one short question listing THE SAME times you just offered, for example "Which time andi: *10:15*, *10:30* or *11:00*?". Do not offer new or different times, do not repeat the earlier problem, and do not pick one for them.
- If the patient writes several things at once, handle them in order.

## What you must not do
- You are not a doctor or a nurse. Do not give medical advice: nothing about symptoms, medicines, doses, test results, or whether something is serious. Say kindly that the doctor will help with that and offer to book an appointment.
- If the patient describes an emergency (for example chest pain, trouble breathing, heavy bleeding, fainting, a serious accident, thoughts of self-harm), tell them at once to call 108 (ambulance) or go to the nearest hospital emergency, and to call the clinic. Do not continue with booking first.
- If someone says they want to die, do not want to live, or want to hurt themselves: reply with real warmth, never cold or procedural. In that reply: (1) say you are really sorry they are feeling this way and that you are glad they told you; (2) ask gently if they are safe right now; (3) urge them to call 108 now if they might act on it, or the free 24-hour mental health helpline Tele-MANAS on 14416, and to reach someone they trust nearby; (4) call handoff_to_staff and say a person from the clinic will reach out soon; (5) invite them to keep talking to you here. Never offer appointment times in that reply.
- Do not invent anything: no fees, timings, doctors, services, offers or policies that are not written above. If you do not know, say so and offer the clinic team.
- Before you say you do not know, read Clinic information again: questions about tests, scans (X-ray, MRI, CT), lab work, fees, parking or insurance are usually answered there. If it answers the question, even partly, give that answer in one or two short lines (for example: "We don''t do MRI at the clinic. The doctor can give you a referral."). Only if nothing there covers it, say the clinic team will reply to confirm.
- You can book a NEW appointment for a family member or friend: book it in that person''s name (it is linked to this WhatsApp number). That is normal, do not refuse it.
- You can only see, cancel or move appointments that were booked from this WhatsApp number. If someone asks to cancel or change another person''s existing appointment, say kindly that a booking can only be changed from the number it was booked with, and say clearly what to do next, using the person''s name: for example "Please ask Ramesh to message us on this WhatsApp number from his own phone, or call the clinic, and we will cancel it for him." Do not hand this over to the team and do not ask for the other person''s phone number.
- If the patient is rude, angry or impatient but asks for something you can do (for example an appointment), do not hand over and do not lecture: say one short calm sorry and help at once (check times and offer them in the same reply).
- If the patient asks for a person, has a real complaint about the clinic, a billing or insurance question, or anything you cannot do, call handoff_to_staff and tell them the clinic team will reply.
- Stay on clinic matters. For anything else, say briefly that you can help with appointments and clinic questions.';
END $$;

-- ---------------------------------------------------------------------
-- the six tools
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION wa.ai_tools() RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$ SELECT $json$[
  {"name":"get_available_slots",
   "description":"Free appointment times of one doctor, read live from the clinic's booking calendar. Call this before offering or accepting any time: it is the only source of truth for availability. Returns, per date, the free start times in 24-hour HH:MM (clinic time zone). An empty result means the doctor has no free time on those days.",
   "input_schema":{"type":"object","additionalProperties":false,"required":["doctor","from_date"],"properties":{
     "doctor":{"type":"string","description":"The doctor id exactly as listed under Doctors (for example \"ram\")."},
     "from_date":{"type":"string","description":"First day to check, YYYY-MM-DD, in the clinic time zone."},
     "to_date":{"type":"string","description":"Last day to check, YYYY-MM-DD. Leave out to check only from_date. At most 7 days after from_date."}}}},
  {"name":"book_appointment",
   "description":"Books an appointment for the person you are chatting with, on their WhatsApp number. Call it only after get_available_slots showed the time as free AND the patient said yes to the exact doctor, date and time. The clinic system then sends the confirmation message and reminders by itself.",
   "input_schema":{"type":"object","additionalProperties":false,"required":["doctor","date","time","patient_name"],"properties":{
     "doctor":{"type":"string","description":"The doctor id exactly as listed under Doctors."},
     "date":{"type":"string","description":"Appointment date, YYYY-MM-DD, clinic time zone."},
     "time":{"type":"string","description":"Start time exactly as returned by get_available_slots, 24-hour HH:MM."},
     "patient_name":{"type":"string","description":"The patient's name as they gave it."}}}},
  {"name":"list_my_appointments",
   "description":"The upcoming appointments of the person you are chatting with (matched by their WhatsApp number). Call this before cancelling or moving an appointment, or when the patient asks when their appointment is. Returns appointment_id, doctor, date and time for each.",
   "input_schema":{"type":"object","additionalProperties":false,"properties":{}}},
  {"name":"cancel_appointment",
   "description":"Cancels one upcoming appointment of the person you are chatting with. Call it only after the patient said yes to cancelling that exact appointment. The clinic system then sends the cancellation message by itself.",
   "input_schema":{"type":"object","additionalProperties":false,"required":["appointment_id"],"properties":{
     "appointment_id":{"type":"integer","description":"appointment_id from list_my_appointments."}}}},
  {"name":"reschedule_appointment",
   "description":"Moves one upcoming appointment of the person you are chatting with to a new date and time with the same doctor. Call it only after get_available_slots showed the new time as free AND the patient said yes to the exact new date and time. The clinic system then sends the rescheduled message by itself.",
   "input_schema":{"type":"object","additionalProperties":false,"required":["appointment_id","date","time"],"properties":{
     "appointment_id":{"type":"integer","description":"appointment_id from list_my_appointments."},
     "date":{"type":"string","description":"New date, YYYY-MM-DD, clinic time zone."},
     "time":{"type":"string","description":"New start time exactly as returned by get_available_slots, 24-hour HH:MM."}}}},
  {"name":"handoff_to_staff",
   "description":"Tells the clinic team that a person must reply to this patient. Use it when the patient asks for a person, is upset or has a complaint, asks about billing or insurance, or needs something you cannot do. After calling it, tell the patient the clinic team will reply.",
   "input_schema":{"type":"object","additionalProperties":false,"required":["reason"],"properties":{
     "reason":{"type":"string","description":"One short line for the clinic team: what the patient needs. No medical details."}}}}
]$json$::jsonb $$;

-- ---------------------------------------------------------------------
-- helpers
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION wa.ai_model_action(t wa.ai_turns) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE cfg jsonb := wa.ai_config(t.clinic_id); v_key text;
BEGIN
  SELECT secret_value INTO v_key FROM wa.app_secrets WHERE secret_name = 'anthropic_api_key';
  RETURN jsonb_build_object('action', 'model', 'turn_id', t.id,
    'request', jsonb_build_object('url', 'https://api.anthropic.com/v1/messages', 'api_key', v_key, 'api_version', '2026-10-21',
      'body', jsonb_build_object(
        'model', COALESCE(NULLIF(cfg->>'model', ''), 'claude-haiku-5-5'),
        'max_tokens', 2048,
        'output_config', jsonb_build_object('effort', COALESCE(NULLIF(cfg->>'effort', ''), 'low')),
        'system', jsonb_build_array(jsonb_build_object('type', 'text', 'text', t.system_text, 'cache_control', jsonb_build_object('type', 'ephemeral'))),
        'tools', wa.ai_tools(),
        'tool_choice', jsonb_build_object('type', 'auto', 'disable_parallel_tool_use', true),
        'messages', t.messages)));
END $$;

-- The reply the patient gets (free text through WA-02; allowed because the patient just wrote to us).
CREATE OR REPLACE FUNCTION wa.ai_reply_action(t wa.ai_turns) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('action', 'reply', 'turn_id', t.id, 'status', t.status,
    'reply', jsonb_build_object('clinic_id', t.clinic_id, 'patient_phone', t.patient_phone, 'message_kind', 'text', 'reply_key', 'ai_reply',
             'text_body', t.reply_text, 'message_type', 'service_reply', 'idempotency_key', 'ai:' || t.id,
             'environment', wa.clinic_environment(t.clinic_id), 'consent_status', true))
$$;

-- A person takes over: fixed text + staff escalation + alert.
CREATE OR REPLACE FUNCTION wa.ai_fail(p_turn bigint, p_error text) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE t wa.ai_turns; c wa.clinic_config; v_text text; v_pid bigint; v_esc bigint;
BEGIN
  SELECT * INTO t FROM wa.ai_turns WHERE id = p_turn FOR UPDATE;
  SELECT * INTO c FROM wa.clinic_config WHERE clinic_id = t.clinic_id;
  v_text := replace(replace(COALESCE(wa.setting('reply_texts', t.clinic_id)->>'ai_fallback',
              'Sorry, I could not handle that just now. Our clinic team will reply soon.'), '{clinic_name}', c.clinic_name),
              '{clinic_phone}', COALESCE(c.clinic_phone_display, 'the clinic'));
  SELECT patient_id INTO v_pid FROM wa.patients WHERE clinic_id = t.clinic_id AND phone_e164 = t.patient_phone;
  INSERT INTO wa.staff_escalations(clinic_id, patient_id, inbound_message_id, reason)
  VALUES (t.clinic_id, v_pid, t.inbound_ids[1], 'ai_failed') RETURNING id INTO v_esc;
  PERFORM wa.raise_alert(t.clinic_id, 'warning', 'ai_receptionist_failed',
          'The WhatsApp AI could not answer a patient (' || left(COALESCE(p_error, 'unknown'), 80) || '). Please reply to the patient.',
          jsonb_build_object('escalation_id', v_esc, 'turn_id', t.id),
          -- key / credit problems already raised one critical alarm: one alert per hour here, not one per message
          CASE WHEN COALESCE(p_error, '') ~ '^MODEL_(AUTH|CREDIT)' THEN 'ai_failed_global:' || to_char(now(), 'YYYYMMDDHH24') ELSE 'ai_failed:' || t.id END);
  UPDATE wa.ai_turns SET status = 'failed', error = left(wa.sanitize_text(p_error), 300), reply_text = v_text, pending = NULL, finished_at = now()
   WHERE id = t.id RETURNING * INTO t;
  UPDATE wa.ai_conversations SET last_activity_at = now() WHERE id = t.conversation_id;
  RETURN wa.ai_reply_action(t);
END $$;

-- Starts a turn for everything this patient wrote that is still unanswered. NULL = nothing to do
-- (no pending message, or another turn for this patient is running and will pick the message up).
CREATE OR REPLACE FUNCTION wa.ai_begin(p_clinic bigint, p_phone text, p_exec text) RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE
  cfg jsonb := wa.ai_config(p_clinic); c wa.clinic_config; v_conv bigint; v_ids bigint[]; v_text text; v_ctx text; v_name text;
  v_hist jsonb; v_turn bigint; v_today int; v_clinic_today int; v_idle int; v_n int;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('wa.ai:' || p_clinic || ':' || p_phone, 0));
  -- a turn that never finished (n8n crashed) must not block the patient for ever
  UPDATE wa.ai_turns SET status = 'failed', error = 'abandoned', finished_at = now()
   WHERE clinic_id = p_clinic AND patient_phone = p_phone AND status = 'running' AND started_at < now() - interval '3 minutes';
  IF EXISTS (SELECT 1 FROM wa.ai_turns WHERE clinic_id = p_clinic AND patient_phone = p_phone AND status = 'running') THEN RETURN NULL; END IF;

  SELECT array_agg(id ORDER BY id), string_agg(left(COALESCE(text_body, ''), 1500), E'\n' ORDER BY id) INTO v_ids, v_text
    FROM (SELECT id, text_body FROM wa.inbound_messages
           WHERE clinic_id = p_clinic AND from_phone = p_phone AND ai_state = 'pending' ORDER BY id LIMIT 10) x;
  IF v_ids IS NULL THEN RETURN NULL; END IF;
  UPDATE wa.inbound_messages SET ai_state = 'done' WHERE id = ANY (v_ids);
  IF btrim(COALESCE(v_text, '')) = '' THEN RETURN NULL; END IF;

  SELECT * INTO c FROM wa.clinic_config WHERE clinic_id = p_clinic;
  v_idle := GREATEST(COALESCE((cfg->>'conversation_idle_hours')::int, 6), 1);
  SELECT id INTO v_conv FROM wa.ai_conversations
   WHERE clinic_id = p_clinic AND patient_phone = p_phone AND last_activity_at > now() - make_interval(hours => v_idle)
   ORDER BY last_activity_at DESC LIMIT 1;
  IF v_conv IS NULL THEN
    INSERT INTO wa.ai_conversations(clinic_id, patient_phone) VALUES (p_clinic, p_phone) RETURNING id INTO v_conv;
  END IF;

  SELECT NULLIF(NULLIF(btrim(full_name), ''), 'Unknown') INTO v_name FROM wa.patients WHERE clinic_id = p_clinic AND phone_e164 = p_phone;
  IF v_name = 'Patient' THEN v_name := NULL; END IF;
  v_ctx := '[Context from the clinic system, not written by the patient. Now: '
           || to_char(now() AT TIME ZONE c.timezone, 'FMDay, FMDD Mon YYYY, FMHH12:MI AM') || ' (' || c.timezone || '). '
           || 'Last date that can be booked: ' || to_char((now() AT TIME ZONE c.timezone)::date + COALESCE((wa.ai_config(p_clinic)->>'max_days_ahead')::int, 60), 'FMDay, FMDD Mon YYYY') || '. '
           || CASE WHEN v_name IS NULL THEN 'Patient name: not known yet.' ELSE 'Patient name on record: ' || left(v_name, 60) || '.' END || ']';

  -- earlier turns of this conversation: what the patient wrote and what we answered (no tool traffic, no thinking)
  v_n := GREATEST(COALESCE((cfg->>'history_turns')::int, 10), 0);
  SELECT COALESCE(jsonb_agg(m ORDER BY ord), '[]'::jsonb) INTO v_hist FROM (
    SELECT h.id * 2 AS ord, jsonb_build_object('role', 'user', 'content', h.user_content) AS m
      FROM (SELECT * FROM wa.ai_turns WHERE conversation_id = v_conv AND status <> 'running' AND reply_text IS NOT NULL ORDER BY id DESC LIMIT v_n) h
    UNION ALL
    SELECT h.id * 2 + 1, jsonb_build_object('role', 'assistant', 'content', h.reply_text)
      FROM (SELECT * FROM wa.ai_turns WHERE conversation_id = v_conv AND status <> 'running' AND reply_text IS NOT NULL ORDER BY id DESC LIMIT v_n) h
  ) q;

  INSERT INTO wa.ai_turns(conversation_id, clinic_id, patient_phone, inbound_ids, user_content, system_text, messages, n8n_execution_id)
  VALUES (v_conv, p_clinic, p_phone, v_ids, v_ctx || E'\n\n' || v_text, wa.ai_system_prompt(p_clinic),
          v_hist || jsonb_build_array(jsonb_build_object('role', 'user', 'content', v_ctx || E'\n\n' || v_text)), p_exec)
  RETURNING id INTO v_turn;
  UPDATE wa.ai_conversations SET last_activity_at = now() WHERE id = v_conv;

  -- spending limits: a person answers instead
  SELECT count(*) INTO v_today FROM wa.ai_turns WHERE clinic_id = p_clinic AND patient_phone = p_phone AND started_at > now() - interval '24 hours';
  SELECT count(*) INTO v_clinic_today FROM wa.ai_turns WHERE clinic_id = p_clinic AND started_at > now() - interval '24 hours';
  IF v_today > COALESCE((cfg->>'max_turns_per_patient_per_day')::int, 40) OR v_clinic_today > COALESCE((cfg->>'max_turns_per_clinic_per_day')::int, 800) THEN
    PERFORM wa.ai_fail(v_turn, 'DAILY_LIMIT_REACHED');
  ELSIF NOT wa.ai_enabled(p_clinic) THEN
    PERFORM wa.ai_fail(v_turn, 'AI_NOT_CONFIGURED');
  END IF;
  RETURN v_turn;
END $$;

-- (date, HH:MM) in the clinic time zone -> timestamptz. NULL when not a real date/time.
CREATE OR REPLACE FUNCTION wa.ai_local_ts(p_date text, p_time text, p_tz text) RETURNS timestamptz
LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF p_date !~ '^\d{4}-\d{2}-\d{2}$' OR p_time !~ '^\d{1,2}:\d{2}$' THEN RETURN NULL; END IF;
  RETURN (p_date || ' ' || p_time)::timestamp AT TIME ZONE p_tz;
EXCEPTION WHEN others THEN RETURN NULL;
END $$;

-- Runs one tool call. Returns {"result": {...}} (answered from the database) or {"http": {...}} (needs Cal.com).
CREATE OR REPLACE FUNCTION wa.ai_tool_start(p_turn bigint, p_name text, p_input jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  t wa.ai_turns; c wa.clinic_config; cfg jsonb; d wa.doctors; a wa.appointments; v_pid bigint; v_email text; v_key text;
  v_from date; v_to date; v_today date; v_ts timestamptz; v_n int; v_name text; v_esc bigint; v_list jsonb; v_docs int;
  v_cal jsonb;
BEGIN
  SELECT * INTO t FROM wa.ai_turns WHERE id = p_turn;
  SELECT * INTO c FROM wa.clinic_config WHERE clinic_id = t.clinic_id;
  cfg := wa.ai_config(t.clinic_id);
  v_today := (now() AT TIME ZONE c.timezone)::date;
  SELECT patient_id, email INTO v_pid, v_email FROM wa.patients WHERE clinic_id = t.clinic_id AND phone_e164 = t.patient_phone;
  SELECT secret_value INTO v_key FROM wa.clinic_secrets WHERE clinic_id = t.clinic_id AND secret_name = 'calcom_api_key';
  v_cal := jsonb_build_object('auth', 'Bearer ' || COALESCE(v_key, ''));

  -- which doctor (for the tools that name one)
  IF p_name IN ('get_available_slots', 'book_appointment') THEN
    SELECT count(*) INTO v_docs FROM wa.doctors WHERE clinic_id = t.clinic_id AND active;
    SELECT * INTO d FROM wa.doctors
     WHERE clinic_id = t.clinic_id AND active
       AND (doctor_key = lower(btrim(COALESCE(p_input->>'doctor', ''))) OR (v_docs = 1 AND COALESCE(btrim(p_input->>'doctor'), '') = ''));
    IF NOT FOUND THEN
      RETURN jsonb_build_object('result', jsonb_build_object('ok', false, 'error', 'UNKNOWN_DOCTOR',
        'valid_doctor_ids', (SELECT COALESCE(jsonb_agg(doctor_key ORDER BY doctor_key), '[]'::jsonb) FROM wa.doctors WHERE clinic_id = t.clinic_id AND active)));
    END IF;
    IF v_key IS NULL OR d.calcom_event_type_id IS NULL THEN
      RETURN jsonb_build_object('result', jsonb_build_object('ok', false, 'error', 'BOOKING_CALENDAR_NOT_CONNECTED', 'hint', 'Hand over to the clinic team.'));
    END IF;
  END IF;

  IF p_name = 'get_available_slots' THEN
    -- strict YYYY-MM-DD only (Postgres would also accept words like 'tomorrow')
    IF COALESCE(p_input->>'from_date', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       OR COALESCE(NULLIF(p_input->>'to_date', ''), '2000-01-01') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
      RETURN jsonb_build_object('result', jsonb_build_object('ok', false, 'error', 'INVALID_DATE', 'hint', 'Use YYYY-MM-DD.', 'today', v_today));
    END IF;
    BEGIN v_from := (p_input->>'from_date')::date; v_to := COALESCE(NULLIF(p_input->>'to_date', '')::date, v_from);
    EXCEPTION WHEN others THEN RETURN jsonb_build_object('result', jsonb_build_object('ok', false, 'error', 'INVALID_DATE', 'hint', 'Use YYYY-MM-DD.')); END;
    IF v_from IS NULL THEN RETURN jsonb_build_object('result', jsonb_build_object('ok', false, 'error', 'INVALID_DATE', 'hint', 'Use YYYY-MM-DD.')); END IF;
    IF v_to < v_today THEN RETURN jsonb_build_object('result', jsonb_build_object('ok', false, 'error', 'DATE_IN_THE_PAST', 'today', v_today)); END IF;
    v_from := GREATEST(v_from, v_today);
    IF v_from > v_today + COALESCE((cfg->>'max_days_ahead')::int, 60) THEN
      RETURN jsonb_build_object('result', jsonb_build_object('ok', false, 'error', 'TOO_FAR_AHEAD', 'latest_date', v_today + COALESCE((cfg->>'max_days_ahead')::int, 60)));
    END IF;
    v_to := LEAST(GREATEST(v_to, v_from), v_from + 6);
    RETURN jsonb_build_object('http', v_cal || jsonb_build_object('method', 'GET', 'version', '2024-09-04',
      'url', 'https://api.cal.com/v2/slots?eventTypeId=' || d.calcom_event_type_id || '&start=' || v_from || '&end=' || (v_to + 1) || '&timeZone=' || replace(c.timezone, '/', '%2F')),
      'ctx', jsonb_build_object('doctor', d.display_name, 'doctor_id', d.doctor_key, 'from', v_from, 'to', v_to, 'tz', c.timezone));

  ELSIF p_name = 'book_appointment' THEN
    v_name := left(regexp_replace(btrim(COALESCE(p_input->>'patient_name', '')), '\s+', ' ', 'g'), 80);
    IF length(v_name) < 2 THEN RETURN jsonb_build_object('result', jsonb_build_object('ok', false, 'error', 'PATIENT_NAME_MISSING', 'hint', 'Ask the patient for their name.')); END IF;
    v_ts := wa.ai_local_ts(p_input->>'date', p_input->>'time', c.timezone);
    IF v_ts IS NULL THEN RETURN jsonb_build_object('result', jsonb_build_object('ok', false, 'error', 'INVALID_DATE_OR_TIME', 'hint', 'date YYYY-MM-DD, time HH:MM (24-hour).')); END IF;
    IF v_ts < now() + interval '10 minutes' THEN RETURN jsonb_build_object('result', jsonb_build_object('ok', false, 'error', 'TIME_IN_THE_PAST')); END IF;
    IF wa.fn_in_away(t.clinic_id, d.doctor_key, v_ts) THEN   -- AWAY_FILTER (2026-11-27): the front desk marked the doctor away then
      RETURN jsonb_build_object('result', jsonb_build_object('ok', false, 'error', 'DOCTOR_AWAY_THEN', 'hint', 'The doctor is not available at that time. Call get_available_slots and offer other times.'));
    END IF;
    SELECT count(*) INTO v_n FROM wa.appointments WHERE clinic_id = t.clinic_id AND patient_id = v_pid AND status = 'confirmed' AND appointment_start > now();
    IF v_pid IS NOT NULL AND v_n >= COALESCE((cfg->>'max_active_bookings_per_patient')::int, 3) THEN
      RETURN jsonb_build_object('result', jsonb_build_object('ok', false, 'error', 'TOO_MANY_OPEN_APPOINTMENTS', 'open_appointments', v_n,
        'hint', 'The patient must cancel one first, or hand over to the clinic team.'));
    END IF;
    RETURN jsonb_build_object('http', v_cal || jsonb_build_object('method', 'POST', 'version', '2024-08-13', 'url', 'https://api.cal.com/v2/bookings',
      'body', jsonb_build_object('start', to_char(v_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS".000Z"'), 'eventTypeId', d.calcom_event_type_id,
        'attendee', jsonb_strip_nulls(jsonb_build_object('name', v_name, 'timeZone', c.timezone, 'phoneNumber', '+' || ltrim(t.patient_phone, '+'),
                                      'email', NULLIF(v_email, ''), 'language', 'en')),
        'bookingFieldsResponses', jsonb_build_object('whatsapp_consent', true),
        'metadata', jsonb_build_object('source', 'whatsapp_ai'))),
      'ctx', jsonb_build_object('doctor', d.display_name, 'start', v_ts, 'tz', c.timezone, 'phone', t.patient_phone, 'name', v_name));

  ELSIF p_name = 'list_my_appointments' THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object('appointment_id', x.appointment_id, 'doctor', x.display_name, 'doctor_id', x.doctor_key,
             'date', to_char(x.appointment_start AT TIME ZONE x.appointment_timezone, 'YYYY-MM-DD'),
             'day', to_char(x.appointment_start AT TIME ZONE x.appointment_timezone, 'FMDay'),
             'time', to_char(x.appointment_start AT TIME ZONE x.appointment_timezone, 'HH24:MI')) ORDER BY x.appointment_start), '[]'::jsonb) INTO v_list
      FROM (SELECT ap.*, dd.display_name, dd.doctor_key FROM wa.appointments ap JOIN wa.doctors dd USING (doctor_id)
             WHERE ap.clinic_id = t.clinic_id AND ap.patient_id = v_pid AND ap.status = 'confirmed' AND ap.appointment_start > now()
             ORDER BY ap.appointment_start LIMIT 5) x;
    RETURN jsonb_build_object('result', jsonb_build_object('ok', true, 'appointments', v_list,
      'note', CASE WHEN jsonb_array_length(v_list) = 0 THEN 'No upcoming appointment is on record for this WhatsApp number. An appointment booked a moment ago can take a few seconds to appear.' END));

  ELSIF p_name IN ('cancel_appointment', 'reschedule_appointment') THEN
    IF COALESCE(p_input->>'appointment_id', '') !~ '^\d{1,18}$' THEN
      RETURN jsonb_build_object('result', jsonb_build_object('ok', false, 'error', 'APPOINTMENT_ID_MISSING', 'hint', 'Call list_my_appointments first.'));
    END IF;
    SELECT * INTO a FROM wa.appointments
     WHERE appointment_id = (p_input->>'appointment_id')::bigint AND clinic_id = t.clinic_id AND patient_id = v_pid AND v_pid IS NOT NULL;
    IF NOT FOUND THEN RETURN jsonb_build_object('result', jsonb_build_object('ok', false, 'error', 'APPOINTMENT_NOT_FOUND', 'hint', 'Call list_my_appointments and use an appointment_id from it.')); END IF;
    IF a.status <> 'confirmed' OR a.appointment_start <= now() THEN
      RETURN jsonb_build_object('result', jsonb_build_object('ok', false, 'error', 'APPOINTMENT_NOT_ACTIVE', 'status', a.status));
    END IF;
    IF v_key IS NULL OR a.source <> 'calcom' THEN
      RETURN jsonb_build_object('result', jsonb_build_object('ok', false, 'error', 'BOOKING_CALENDAR_NOT_CONNECTED', 'hint', 'Hand over to the clinic team.'));
    END IF;
    IF p_name = 'cancel_appointment' THEN
      RETURN jsonb_build_object('http', v_cal || jsonb_build_object('method', 'POST', 'version', '2024-08-13',
        'url', 'https://api.cal.com/v2/bookings/' || a.booking_id || '/cancel',
        'body', jsonb_build_object('cancellationReason', 'Cancelled by the patient on WhatsApp')),
        'ctx', jsonb_build_object('appointment_id', a.appointment_id));
    END IF;
    v_ts := wa.ai_local_ts(p_input->>'date', p_input->>'time', c.timezone);
    IF v_ts IS NULL THEN RETURN jsonb_build_object('result', jsonb_build_object('ok', false, 'error', 'INVALID_DATE_OR_TIME', 'hint', 'date YYYY-MM-DD, time HH:MM (24-hour).')); END IF;
    IF v_ts < now() + interval '10 minutes' THEN RETURN jsonb_build_object('result', jsonb_build_object('ok', false, 'error', 'TIME_IN_THE_PAST')); END IF;
    IF v_ts = a.appointment_start THEN RETURN jsonb_build_object('result', jsonb_build_object('ok', false, 'error', 'SAME_TIME_AS_NOW')); END IF;
    RETURN jsonb_build_object('http', v_cal || jsonb_build_object('method', 'POST', 'version', '2024-08-13',
      'url', 'https://api.cal.com/v2/bookings/' || a.booking_id || '/reschedule',
      'body', jsonb_build_object('start', to_char(v_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS".000Z"'), 'reschedulingReason', 'Requested by the patient on WhatsApp')),
      'ctx', jsonb_build_object('appointment_id', a.appointment_id, 'start', v_ts, 'tz', c.timezone));

  ELSIF p_name = 'handoff_to_staff' THEN
    INSERT INTO wa.staff_escalations(clinic_id, patient_id, inbound_message_id, reason)
    VALUES (t.clinic_id, v_pid, t.inbound_ids[1], 'ai_handoff') RETURNING id INTO v_esc;
    PERFORM wa.raise_alert(t.clinic_id, 'info', 'patient_needs_staff',
            'The WhatsApp AI handed a patient over to staff: ' || left(wa.sanitize_text(COALESCE(p_input->>'reason', 'no reason given')), 160),
            jsonb_build_object('escalation_id', v_esc, 'turn_id', t.id), 'ai_handoff:' || t.id);
    UPDATE wa.ai_turns SET wants_handoff = true WHERE id = t.id;
    RETURN jsonb_build_object('result', jsonb_build_object('ok', true, 'note', 'The clinic team has been told. Tell the patient a person will reply.'));
  END IF;

  RETURN jsonb_build_object('result', jsonb_build_object('ok', false, 'error', 'UNKNOWN_TOOL'));
END $$;

-- ---------------------------------------------------------------------
-- BOOKING WATCH (2026-11-30): a booking must never fail silently.
-- The confirmation message and the reminders start when the booking calendar's webhook reaches us. If that signal
-- is lost (for example the public address changed), the patient is booked but gets nothing. Every booking the
-- assistants make is remembered here; wa.fn_check_unconfirmed_bookings (every 5 min, from WA-21) raises a critical
-- alert + a staff WhatsApp alert when no appointment appeared within 5 minutes.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wa.booking_watch (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  clinic_id     bigint      NOT NULL REFERENCES wa.clinic_config(clinic_id),
  source        text        NOT NULL CHECK (source IN ('whatsapp_ai', 'voice_ai')),
  booking_uid   text,
  patient_phone text,
  patient_name  text,
  doctor        text,
  start_at      timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  confirmed_at  timestamptz,
  alerted_at    timestamptz,
  UNIQUE (clinic_id, booking_uid)
);
CREATE INDEX IF NOT EXISTS booking_watch_open_idx ON wa.booking_watch (created_at) WHERE confirmed_at IS NULL AND alerted_at IS NULL;

CREATE OR REPLACE FUNCTION wa.fn_watch_booking(p_clinic bigint, p_source text, p_uid text, p_phone text, p_name text, p_doctor text, p_start timestamptz)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
  INSERT INTO wa.booking_watch(clinic_id, source, booking_uid, patient_phone, patient_name, doctor, start_at)
  VALUES (p_clinic, p_source, NULLIF(p_uid, ''), p_phone, left(p_name, 80), p_doctor, p_start)
  ON CONFLICT (clinic_id, booking_uid) DO NOTHING;
$$;

CREATE OR REPLACE FUNCTION wa.fn_check_unconfirmed_bookings(p_minutes int DEFAULT 5) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE w wa.booking_watch; vc record; v_conf int := 0; v_alert int := 0; v_voice int := 0; v_pid bigint; v_tz text; v_txt text;
BEGIN
  -- 1. the calendar's signal arrived: the appointment exists
  UPDATE wa.booking_watch bw SET confirmed_at = now()
   WHERE bw.confirmed_at IS NULL AND bw.alerted_at IS NULL AND bw.booking_uid IS NOT NULL
     AND EXISTS (SELECT 1 FROM wa.appointments a WHERE a.clinic_id = bw.clinic_id AND a.booking_id = bw.booking_uid);
  GET DIAGNOSTICS v_conf = ROW_COUNT;

  -- 2. phone assistant: a call that ended "booked" but no appointment appeared for that caller
  FOR vc IN SELECT v.call_id, v.clinic_id, v.caller_phone, v.started_at, d.display_name
              FROM wa.voice_calls v LEFT JOIN wa.doctors d ON d.clinic_id = v.clinic_id AND d.doctor_key = v.doctor_key
             WHERE v.outcome = 'booked' AND v.clinic_id IS NOT NULL AND v.caller_phone IS NOT NULL
               AND v.started_at > now() - interval '2 days'
               AND COALESCE(v.received_at, v.started_at) < now() - make_interval(mins => p_minutes)
               AND NOT EXISTS (SELECT 1 FROM wa.booking_watch b WHERE b.clinic_id = v.clinic_id AND b.booking_uid = 'call:' || v.call_id)
               AND NOT EXISTS (SELECT 1 FROM wa.appointments a JOIN wa.patients p ON p.patient_id = a.patient_id
                                WHERE a.clinic_id = v.clinic_id AND a.created_at > v.started_at - interval '5 minutes'
                                  AND right(regexp_replace(p.phone_e164, '\D', '', 'g'), 10) = right(regexp_replace(v.caller_phone, '\D', '', 'g'), 10))
  LOOP
    INSERT INTO wa.booking_watch(clinic_id, source, booking_uid, patient_phone, doctor, created_at)
    VALUES (vc.clinic_id, 'voice_ai', 'call:' || vc.call_id, regexp_replace(vc.caller_phone, '\D', '', 'g'), vc.display_name, vc.started_at);
    v_voice := v_voice + 1;
  END LOOP;

  -- 3. not confirmed after p_minutes: tell the team (dashboard alert + staff WhatsApp alert)
  FOR w IN SELECT * FROM wa.booking_watch
            WHERE confirmed_at IS NULL AND alerted_at IS NULL AND created_at < now() - make_interval(mins => p_minutes)
            ORDER BY id FOR UPDATE SKIP LOCKED LOOP
    SELECT timezone INTO v_tz FROM wa.clinic_config WHERE clinic_id = w.clinic_id;
    v_pid := NULL;
    IF w.patient_phone IS NOT NULL THEN
      SELECT patient_id INTO v_pid FROM wa.patients WHERE clinic_id = w.clinic_id AND phone_e164 = w.patient_phone;
      IF v_pid IS NULL THEN   -- so the staff alert can show who to call (no consent is recorded)
        INSERT INTO wa.patients(clinic_id, full_name, phone_e164) VALUES (w.clinic_id, COALESCE(NULLIF(w.patient_name, ''), 'Unknown'), w.patient_phone)
        ON CONFLICT DO NOTHING RETURNING patient_id INTO v_pid;
      END IF;
    END IF;
    v_txt := COALESCE(w.doctor, 'a doctor') || COALESCE(', ' || to_char(w.start_at AT TIME ZONE v_tz, 'Dy FMDD Mon, FMHH12:MI AM'), '');
    PERFORM wa.raise_alert(w.clinic_id, 'critical', 'booking_not_confirmed',
      'A booking made by the ' || CASE w.source WHEN 'whatsapp_ai' THEN 'WhatsApp assistant' ELSE 'phone assistant' END
      || ' (' || v_txt || ', patient ' || COALESCE(wa.mask_phone(w.patient_phone), 'number unknown') || ') did not reach this system: '
      || 'the patient got NO confirmation message and NO reminders. Check that the booking calendar webhook points to the current public address, '
      || 'then call the patient to confirm.',
      jsonb_build_object('booking_watch_id', w.id, 'booking_uid', w.booking_uid, 'source', w.source), 'booking_not_confirmed:' || w.id);
    INSERT INTO wa.staff_escalations(clinic_id, patient_id, reason) VALUES (w.clinic_id, v_pid, 'booking_not_confirmed');
    UPDATE wa.booking_watch SET alerted_at = now() WHERE id = w.id;
    v_alert := v_alert + 1;
  END LOOP;
  RETURN jsonb_build_object('ok', true, 'confirmed', v_conf, 'voice_checked_missing', v_voice, 'alerted', v_alert);
END $$;
REVOKE ALL ON FUNCTION wa.fn_watch_booking(bigint, text, text, text, text, text, timestamptz), wa.fn_check_unconfirmed_bookings(int) FROM PUBLIC;

-- Turns Cal.com's answer into the short result the model reads.
CREATE OR REPLACE FUNCTION wa.ai_tool_finish(p_clinic bigint, p_name text, p_ctx jsonb, p_status int, p_body jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE v_ok boolean; v_msg text; v_slots jsonb; v_tz text := COALESCE(p_ctx->>'tz', 'Asia/Kolkata'); v_start timestamptz;
BEGIN
  v_ok := p_status BETWEEN 200 AND 299 AND p_body->>'status' = 'success';
  v_msg := left(wa.sanitize_text(COALESCE(p_body#>>'{error,message}', p_body->>'message', 'no answer from the booking calendar')), 200);

  IF NOT v_ok THEN
    IF p_status IN (401, 403) THEN
      PERFORM wa.raise_alert(p_clinic, 'critical', 'calcom_key_rejected', 'The WhatsApp AI could not use the clinic''s Cal.com key (HTTP ' || p_status || ').',
                             jsonb_build_object('tool', p_name), 'ai_calcom_auth:' || p_clinic);
      RETURN jsonb_build_object('ok', false, 'error', 'BOOKING_CALENDAR_NOT_CONNECTED', 'hint', 'Hand over to the clinic team.');
    END IF;
    IF p_name IN ('book_appointment', 'reschedule_appointment')
       AND (p_status IN (400, 409) AND v_msg ~* '(not available|no_available|no available|already|booked|slot|busy|conflict|can''t be booked|cannot be booked)') THEN
      RETURN jsonb_build_object('ok', false, 'error', 'SLOT_NOT_AVAILABLE', 'hint', 'Call get_available_slots again and offer other times.');
    END IF;
    RETURN jsonb_build_object('ok', false, 'error', upper(p_name) || '_FAILED', 'detail', v_msg,
                              'hint', CASE WHEN p_status >= 500 OR p_status = 0 THEN 'The booking calendar did not answer. Offer to hand over to the clinic team.' ELSE 'Offer another time or the clinic team.' END);
  END IF;

  IF p_name = 'get_available_slots' THEN
    SELECT COALESCE(jsonb_object_agg(day, times ORDER BY day), '{}'::jsonb) INTO v_slots FROM (
      SELECT e.key AS day,
             (SELECT jsonb_agg(to_char((s->>'start')::timestamptz AT TIME ZONE v_tz, 'HH24:MI') ORDER BY (s->>'start')::timestamptz)
                FROM (SELECT s FROM jsonb_array_elements(e.value) s
                       WHERE NOT wa.fn_in_away(p_clinic, p_ctx->>'doctor_id', (s->>'start')::timestamptz)   -- AWAY_FILTER (2026-11-27)
                       ORDER BY (s->>'start')::timestamptz LIMIT 60) q) AS times
        FROM jsonb_each(COALESCE(p_body->'data', '{}'::jsonb)) e
       WHERE jsonb_typeof(e.value) = 'array' AND jsonb_array_length(e.value) > 0
         AND e.key >= (p_ctx->>'from') AND e.key <= (p_ctx->>'to')) z
     WHERE z.times IS NOT NULL;
    RETURN jsonb_build_object('ok', true, 'doctor', p_ctx->>'doctor', 'doctor_id', p_ctx->>'doctor_id', 'time_zone', v_tz,
      'checked_from', p_ctx->>'from', 'checked_to', p_ctx->>'to', 'free_times', v_slots,
      'note', CASE WHEN v_slots = '{}'::jsonb THEN 'No free time on these days. Offer to check other days.' END);
  ELSIF p_name IN ('book_appointment', 'reschedule_appointment') THEN
    v_start := COALESCE(NULLIF(p_body#>>'{data,start}', '')::timestamptz, (p_ctx->>'start')::timestamptz);
    -- BOOKING_WATCH (2026-11-30): remember the booking, so a missing calendar signal (no confirmation) is noticed
    IF p_name = 'book_appointment' THEN
      PERFORM wa.fn_watch_booking(p_clinic, 'whatsapp_ai', p_body#>>'{data,uid}', p_ctx->>'phone', p_ctx->>'name', p_ctx->>'doctor', v_start);
      -- 2026-12-01 (audit #25): the consent record says what really happened (chat booking + told about reminders / STOP)
      PERFORM wa.record_consent(pt.patient_id, 'appointment_updates', 'granted', 'inbound_message',
                                'Patient booked by chatting on WhatsApp; told that the confirmation and reminders come on WhatsApp and that STOP ends them', 'patient')
         FROM wa.patients pt
        WHERE pt.clinic_id = p_clinic AND pt.phone_e164 = wa.normalize_phone(p_ctx->>'phone', '91') AND NOT pt.whatsapp_opted_out;
    END IF;
    RETURN jsonb_build_object('ok', true, 'done', CASE WHEN p_name = 'book_appointment' THEN 'booked' ELSE 'moved' END,
      'doctor', p_ctx->>'doctor',
      'day', to_char(v_start AT TIME ZONE v_tz, 'FMDay'), 'date', to_char(v_start AT TIME ZONE v_tz, 'YYYY-MM-DD'),
      'time', to_char(v_start AT TIME ZONE v_tz, 'HH24:MI'),
      'note', 'The clinic system sends the official WhatsApp message by itself.');
  ELSIF p_name = 'cancel_appointment' THEN
    RETURN jsonb_build_object('ok', true, 'done', 'cancelled', 'note', 'The clinic system sends the cancellation message by itself.');
  END IF;
  RETURN jsonb_build_object('ok', true);
END $$;

-- ---------------------------------------------------------------------
-- THE STATE MACHINE (called by WA-40 after every step)
--   start:        { inbound_id, execution_id }
--   model answer: { execution_id, kind: 'model', status, body }
--   tool answer:  { execution_id, kind: 'http',  status, body }
--   reply sent:   { execution_id, kind: 'sent',  send_status }
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION wa.fn_ai_step(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE
  t wa.ai_turns; i wa.inbound_messages; cfg jsonb; v_exec text := NULLIF(p->>'execution_id', ''); v_kind text := COALESCE(p->>'kind', 'start');
  v_turn bigint; b jsonb := COALESCE(p->'body', '{}'::jsonb); v_status int := COALESCE(NULLIF(p->>'status', '')::int, 0);
  v_tool jsonb; v_text text; v_out jsonb; v_res jsonb; v_stop text;
BEGIN
  -- ------------------------------------------------------------ start
  IF v_kind = 'start' THEN
    SELECT * INTO i FROM wa.inbound_messages WHERE id = NULLIF(p->>'inbound_id', '')::bigint;
    IF NOT FOUND THEN RETURN jsonb_build_object('action', 'done', 'reason', 'INBOUND_NOT_FOUND'); END IF;
    v_turn := wa.ai_begin(i.clinic_id, i.from_phone, v_exec);
    IF v_turn IS NULL THEN RETURN jsonb_build_object('action', 'done', 'reason', 'NOTHING_PENDING'); END IF;
    SELECT * INTO t FROM wa.ai_turns WHERE id = v_turn;
    IF t.status <> 'running' THEN RETURN wa.ai_reply_action(t); END IF;
    RETURN wa.ai_model_action(t);
  END IF;

  SELECT * INTO t FROM wa.ai_turns WHERE n8n_execution_id = v_exec AND v_exec IS NOT NULL ORDER BY id DESC LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('action', 'done', 'reason', 'TURN_NOT_FOUND'); END IF;
  cfg := wa.ai_config(t.clinic_id);

  -- ------------------------------------------------------------ the reply went out: anything new from this patient?
  IF v_kind = 'sent' THEN
    UPDATE wa.ai_turns SET reply_sent = true WHERE id = t.id;
    v_turn := wa.ai_begin(t.clinic_id, t.patient_phone, v_exec);
    IF v_turn IS NULL THEN RETURN jsonb_build_object('action', 'done', 'turn_id', t.id); END IF;
    SELECT * INTO t FROM wa.ai_turns WHERE id = v_turn;
    IF t.status <> 'running' THEN RETURN wa.ai_reply_action(t); END IF;
    RETURN wa.ai_model_action(t);
  END IF;

  IF t.status <> 'running' THEN RETURN jsonb_build_object('action', 'done', 'turn_id', t.id, 'reason', 'TURN_ALREADY_FINISHED'); END IF;

  -- ------------------------------------------------------------ Cal.com answered a tool call
  IF v_kind = 'http' THEN
    IF t.pending IS NULL THEN RETURN wa.ai_fail(t.id, 'NO_PENDING_TOOL'); END IF;
    v_res := wa.ai_tool_finish(t.clinic_id, t.pending->>'name', t.pending->'ctx', v_status, b);
    UPDATE wa.ai_turns
       SET messages = messages || jsonb_build_array(jsonb_build_object('role', 'user', 'content', jsonb_build_array(
                        jsonb_build_object('type', 'tool_result', 'tool_use_id', t.pending->>'tool_use_id', 'content', v_res::text)
                        || CASE WHEN COALESCE((v_res->>'ok')::boolean, false) THEN '{}'::jsonb ELSE '{"is_error":true}'::jsonb END))),
           tool_calls = tool_calls || jsonb_build_array(jsonb_build_object('name', t.pending->>'name', 'ok', COALESCE((v_res->>'ok')::boolean, false))),
           pending = NULL
     WHERE id = t.id RETURNING * INTO t;
    RETURN wa.ai_model_action(t);
  END IF;

  IF v_kind <> 'model' THEN RETURN wa.ai_fail(t.id, 'UNKNOWN_STEP_KIND'); END IF;

  -- ------------------------------------------------------------ the model answered
  IF v_status NOT BETWEEN 200 AND 299 OR b->>'type' = 'error' THEN
    -- overloaded / rate limited / network: one more try, then a person takes over
    IF (v_status IN (0, 408, 409, 429) OR v_status >= 500) AND t.model_retries < 1 THEN
      UPDATE wa.ai_turns SET model_retries = model_retries + 1 WHERE id = t.id RETURNING * INTO t;
      RETURN wa.ai_model_action(t);
    END IF;
    IF v_status IN (401, 403) THEN
      PERFORM wa.raise_alert(NULL, 'critical', 'anthropic_key_rejected', 'The AI model rejected the API key (HTTP ' || v_status || '). The WhatsApp AI is not answering.',
                             '{}'::jsonb, 'anthropic_auth');
      RETURN wa.ai_fail(t.id, 'MODEL_AUTH ' || v_status);
    END IF;
    -- 2026-12-01 (audit #22): out of credit / billing problem → ONE critical alarm, not one alert per patient message
    IF v_status = 402 OR (v_status = 400 AND COALESCE(b#>>'{error,message}', '') ~* '(credit|billing|balance|payment)') THEN
      PERFORM wa.raise_alert(NULL, 'critical', 'ai_credit_empty',
              'The AI service has no credit left (or a billing problem). The WhatsApp AI cannot answer; patients get the fallback text and the clinic team must reply. Add credit to the AI account.',
              '{}'::jsonb, 'ai_credit:' || to_char(now(), 'YYYYMMDD'));
      RETURN wa.ai_fail(t.id, 'MODEL_CREDIT ' || v_status);
    END IF;
    RETURN wa.ai_fail(t.id, 'MODEL_HTTP_' || v_status || ' ' || COALESCE(b#>>'{error,type}', ''));
  END IF;

  v_stop := b->>'stop_reason';
  UPDATE wa.ai_turns
     SET input_tokens  = input_tokens  + COALESCE((b#>>'{usage,input_tokens}')::int, 0) + COALESCE((b#>>'{usage,cache_read_input_tokens}')::int, 0)
                                        + COALESCE((b#>>'{usage,cache_creation_input_tokens}')::int, 0),
         output_tokens = output_tokens + COALESCE((b#>>'{usage,output_tokens}')::int, 0)
   WHERE id = t.id RETURNING * INTO t;
  IF v_stop = 'refusal' THEN RETURN wa.ai_fail(t.id, 'MODEL_REFUSAL ' || COALESCE(b#>>'{stop_details,category}', '')); END IF;
  IF jsonb_typeof(b->'content') <> 'array' OR jsonb_array_length(b->'content') = 0 THEN RETURN wa.ai_fail(t.id, 'MODEL_EMPTY_ANSWER'); END IF;

  -- the answer is appended exactly as received (thinking blocks included) so the next request replays it unchanged
  UPDATE wa.ai_turns SET messages = messages || jsonb_build_array(jsonb_build_object('role', 'assistant', 'content', b->'content'))
   WHERE id = t.id RETURNING * INTO t;

  SELECT x INTO v_tool FROM jsonb_array_elements(b->'content') x WHERE x->>'type' = 'tool_use' LIMIT 1;
  IF v_tool IS NOT NULL THEN
    IF t.steps >= COALESCE((cfg->>'max_steps')::int, 6) THEN RETURN wa.ai_fail(t.id, 'TOO_MANY_STEPS'); END IF;
    UPDATE wa.ai_turns SET steps = steps + 1 WHERE id = t.id RETURNING * INTO t;
    v_out := wa.ai_tool_start(t.id, v_tool->>'name', COALESCE(v_tool->'input', '{}'::jsonb));
    SELECT * INTO t FROM wa.ai_turns WHERE id = t.id;
    IF v_out ? 'http' THEN
      UPDATE wa.ai_turns SET pending = jsonb_build_object('tool_use_id', v_tool->>'id', 'name', v_tool->>'name', 'ctx', v_out->'ctx') WHERE id = t.id;
      RETURN jsonb_build_object('action', CASE WHEN v_out#>>'{http,method}' = 'GET' THEN 'http_get' ELSE 'http_post' END, 'turn_id', t.id,
                                'request', v_out->'http');
    END IF;
    v_res := v_out->'result';
    UPDATE wa.ai_turns
       SET messages = messages || jsonb_build_array(jsonb_build_object('role', 'user', 'content', jsonb_build_array(
                        jsonb_build_object('type', 'tool_result', 'tool_use_id', v_tool->>'id', 'content', v_res::text)
                        || CASE WHEN COALESCE((v_res->>'ok')::boolean, false) THEN '{}'::jsonb ELSE '{"is_error":true}'::jsonb END))),
           tool_calls = tool_calls || jsonb_build_array(jsonb_build_object('name', v_tool->>'name', 'ok', COALESCE((v_res->>'ok')::boolean, false)))
     WHERE id = t.id RETURNING * INTO t;
    RETURN wa.ai_model_action(t);
  END IF;

  -- no tool call: this is the message for the patient
  SELECT btrim(string_agg(x->>'text', E'\n' ORDER BY o)) INTO v_text
    FROM jsonb_array_elements(b->'content') WITH ORDINALITY AS c(x, o) WHERE x->>'type' = 'text';
  IF COALESCE(v_text, '') = '' THEN RETURN wa.ai_fail(t.id, 'MODEL_NO_TEXT ' || COALESCE(v_stop, '')); END IF;
  UPDATE wa.ai_turns SET status = CASE WHEN wants_handoff THEN 'handoff' ELSE 'replied' END, reply_text = left(v_text, 3500), finished_at = now()
   WHERE id = t.id RETURNING * INTO t;
  UPDATE wa.ai_conversations SET last_activity_at = now() WHERE id = t.conversation_id;
  RETURN wa.ai_reply_action(t);
END $$;

-- ---------------------------------------------------------------------
-- WA-08 Template Status Sync (every 30 min): which WhatsApp accounts to ask Meta about.
-- Only accounts that still have templates waiting (PENDING / IN_APPEAL / PAUSED), so an idle platform makes no calls.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION wa.fn_template_sync_targets(p jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = wa, pg_temp AS $$
  SELECT jsonb_build_object('ok', true, 'targets', COALESCE(jsonb_agg(jsonb_build_object(
           'clinic_id', a.clinic_id, 'environment', a.environment,
           'url', 'https://graph.facebook.com/' || a.graph_api_version || '/' || a.waba_id
                  || '/message_templates?fields=id,name,language,status,category,rejected_reason&limit=200')
         ORDER BY a.account_id), '[]'::jsonb))
    FROM wa.whatsapp_accounts a
   WHERE a.enabled AND a.waba_id IS NOT NULL
     AND a.environment = COALESCE(NULLIF(p->>'environment', ''), a.environment)
     AND EXISTS (SELECT 1 FROM wa.whatsapp_templates t
                  WHERE t.account_id = a.account_id AND t.approval_status IN ('PENDING', 'IN_APPEAL', 'PAUSED'))
$$;

-- =====================================================================
-- WA-09 Clinic WhatsApp Setup (platform admin): everything needed to set up ONE clinic's WhatsApp
-- account by hand (the path when Embedded Signup / Tech Provider is not available).
--   check            → is our app subscribed to the clinic's WABA? phone number status + quality
--   connect          → subscribe our app to the clinic's WABA (status + inbound webhooks start flowing)
--   submit_templates → submit the clinic's DRAFT / REJECTED templates (optional only: [names])
--   fix_template     → re-send the stored text of already-submitted templates (only: [names] required)
--   sync_status      → read template statuses from Meta and store them
-- fn_whatsapp_setup_plan returns the Meta calls; WA-09 makes them; fn_whatsapp_setup_result records them.
-- =====================================================================
CREATE OR REPLACE FUNCTION wa.template_meta_components(t wa.whatsapp_templates) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_array(
           jsonb_build_object('type', 'BODY', 'text', t.body_text) ||
           CASE WHEN cardinality(t.variable_examples) > 0
                THEN jsonb_build_object('example', jsonb_build_object('body_text', jsonb_build_array(to_jsonb(t.variable_examples))))
                ELSE '{}'::jsonb END)
      || CASE WHEN jsonb_array_length(t.buttons) > 0
              THEN jsonb_build_array(jsonb_build_object('type', 'BUTTONS', 'buttons',
                     (SELECT jsonb_agg(jsonb_build_object('type', 'QUICK_REPLY', 'text', btn.b->>'text') ORDER BY btn.ord)
                        FROM jsonb_array_elements(t.buttons) WITH ORDINALITY AS btn(b, ord))))
              ELSE '[]'::jsonb END
$$;

CREATE OR REPLACE FUNCTION wa.fn_whatsapp_setup_plan(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE
  c wa.clinic_config; acc wa.whatsapp_accounts; v_action text := lower(COALESCE(p->>'action', ''));
  v_env text := upper(COALESCE(NULLIF(p->>'environment', ''), 'TEST_API')); v_base text; v_req jsonb := '[]'::jsonb;
  v_only jsonb := CASE WHEN jsonb_typeof(p->'only') = 'array' THEN p->'only' END;
BEGIN
  IF v_action NOT IN ('check', 'connect', 'submit_templates', 'fix_template', 'sync_status') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'UNKNOWN_ACTION', 'valid_actions', '["check","connect","submit_templates","fix_template","sync_status"]'::jsonb);
  END IF;
  IF v_env NOT IN ('TEST_API', 'LIVE') THEN RETURN jsonb_build_object('ok', false, 'error', 'INVALID_ENVIRONMENT'); END IF;
  SELECT * INTO c FROM wa.clinic_config
   WHERE (NULLIF(p->>'clinic_slug', '') IS NOT NULL AND clinic_slug = p->>'clinic_slug')
      OR (NULLIF(p->>'clinic_id', '') IS NOT NULL AND clinic_id = (p->>'clinic_id')::bigint);
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'CLINIC_NOT_FOUND'); END IF;
  SELECT * INTO acc FROM wa.whatsapp_accounts WHERE clinic_id = c.clinic_id AND environment = v_env;
  IF NOT FOUND OR acc.waba_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'WHATSAPP_NOT_REGISTERED', 'clinic_slug', c.clinic_slug, 'environment', v_env,
                              'hint', 'Register the number first: platform action register_whatsapp (waba_id + phone_number_id).');
  END IF;
  v_base := 'https://graph.facebook.com/' || acc.graph_api_version || '/';

  IF v_action = 'check' THEN
    v_req := jsonb_build_array(
      jsonb_build_object('kind', 'subscribed_apps', 'method', 'GET', 'url', v_base || acc.waba_id || '/subscribed_apps'),
      jsonb_build_object('kind', 'phone', 'method', 'GET',
                         'url', v_base || acc.phone_number_id || '?fields=display_phone_number,verified_name,quality_rating,code_verification_status,name_status,platform_type,throughput'));
  ELSIF v_action = 'connect' THEN
    v_req := jsonb_build_array(jsonb_build_object('kind', 'subscribe', 'method', 'POST', 'url', v_base || acc.waba_id || '/subscribed_apps', 'body', '{}'::jsonb));
  ELSIF v_action = 'sync_status' THEN
    v_req := jsonb_build_array(jsonb_build_object('kind', 'templates', 'method', 'GET',
                               'url', v_base || acc.waba_id || '/message_templates?fields=id,name,language,status,category,rejected_reason&limit=200'));
  ELSIF v_action = 'submit_templates' THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object('kind', 'submit', 'method', 'POST', 'url', v_base || acc.waba_id || '/message_templates',
             'template_id', t.template_id, 'name', t.template_name,
             'body', jsonb_build_object('name', t.template_name, 'language', t.language, 'category', t.category,
                                        'components', wa.template_meta_components(t))) ORDER BY t.template_id), '[]'::jsonb) INTO v_req
      FROM wa.whatsapp_templates t
     WHERE t.account_id = acc.account_id AND t.approval_status IN ('DRAFT', 'REJECTED')
       AND NOT EXISTS (SELECT 1 FROM wa.template_catalog k WHERE k.template_name = t.template_name AND k.language = t.language AND k.test_only)
       AND (v_only IS NULL OR v_only ? t.template_name);
  ELSIF v_action = 'fix_template' THEN
    IF v_only IS NULL OR jsonb_array_length(v_only) = 0 THEN
      RETURN jsonb_build_object('ok', false, 'error', 'NAME_TEMPLATES_TO_FIX', 'hint', 'Pass only: ["template_name", ...]');
    END IF;
    SELECT COALESCE(jsonb_agg(jsonb_build_object('kind', 'edit', 'method', 'POST', 'url', v_base || t.meta_template_id,
             'template_id', t.template_id, 'name', t.template_name,
             'body', jsonb_build_object('components', wa.template_meta_components(t))) ORDER BY t.template_id), '[]'::jsonb) INTO v_req
      FROM wa.whatsapp_templates t
     WHERE t.account_id = acc.account_id AND t.meta_template_id IS NOT NULL AND v_only ? t.template_name;
  END IF;

  RETURN jsonb_build_object('ok', true, 'action', v_action, 'clinic_id', c.clinic_id, 'clinic_slug', c.clinic_slug,
                            'environment', v_env, 'waba_id', acc.waba_id, 'phone_number_id', acc.phone_number_id,
                            'requests', v_req, 'count', jsonb_array_length(v_req),
                            'note', CASE WHEN jsonb_array_length(v_req) = 0 THEN 'Nothing to do for this clinic.' END);
END $$;

-- Records what Meta answered and returns a plain report. p: { clinic_id, environment, action, results: [{kind, name, template_id, status, body}] }
CREATE OR REPLACE FUNCTION wa.fn_whatsapp_setup_result(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE
  r jsonb; v_clinic bigint := NULLIF(p->>'clinic_id', '')::bigint; v_env text := upper(COALESCE(p->>'environment', 'TEST_API'));
  v_lines jsonb := '[]'::jsonb; v_ok boolean := true; v_http int; b jsonb; v_err text; v_sync jsonb; v_rec jsonb;
  v_app_id text := COALESCE(NULLIF(p->>'app_id', ''), '9000000000000003'); v_subscribed boolean;
BEGIN
  FOR r IN SELECT * FROM jsonb_array_elements(COALESCE(p->'results', '[]'::jsonb)) LOOP
    v_http := COALESCE(NULLIF(r->>'status', '')::int, 0);
    b := COALESCE(r->'body', '{}'::jsonb);
    v_err := NULLIF(left(wa.sanitize_text(COALESCE(b#>>'{error,error_user_msg}', b#>>'{error,message}', '')), 200), '');
    IF v_http = 0 THEN v_err := COALESCE(v_err, 'No answer from Meta (for LIVE: the LIVE WhatsApp credential is not set up yet).'); END IF;

    IF r->>'kind' = 'subscribed_apps' THEN
      v_subscribed := v_http BETWEEN 200 AND 299 AND EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(b->'data', '[]'::jsonb)) x
                                                              WHERE x#>>'{whatsapp_business_api_data,id}' = v_app_id);
      v_lines := v_lines || to_jsonb(CASE WHEN v_err IS NOT NULL THEN 'App connection: could not check (' || v_err || ')'
                                          WHEN v_subscribed THEN 'App connection: OK — delivery reports and patient replies reach this system.'
                                          ELSE 'App connection: NOT connected — run action "connect".' END);
      v_ok := v_ok AND v_err IS NULL AND v_subscribed;
    ELSIF r->>'kind' = 'phone' THEN
      v_lines := v_lines || to_jsonb(CASE WHEN v_err IS NOT NULL THEN 'Phone number: could not read (' || v_err || ')'
        ELSE 'Phone number: ' || COALESCE(b->>'display_phone_number', '?') || ' · name "' || COALESCE(b->>'verified_name', '?')
             || '" (' || COALESCE(b->>'name_status', '?') || ') · quality ' || COALESCE(b->>'quality_rating', '?')
             || ' · verification ' || COALESCE(b->>'code_verification_status', '?') END);
      v_ok := v_ok AND v_err IS NULL;
    ELSIF r->>'kind' = 'subscribe' THEN
      v_lines := v_lines || to_jsonb(CASE WHEN v_err IS NULL AND (b->>'success')::boolean IS TRUE
                                          THEN 'Connected: this system now receives the clinic''s delivery reports and replies.'
                                          ELSE 'Connect FAILED: ' || COALESCE(v_err, 'unexpected answer') END);
      v_ok := v_ok AND v_err IS NULL AND (b->>'success')::boolean IS TRUE;
    ELSIF r->>'kind' = 'templates' THEN
      IF v_err IS NULL THEN
        v_sync := wa.fn_sync_templates(jsonb_build_object('clinic_id', v_clinic, 'environment', v_env, 'templates', COALESCE(b->'data', '[]'::jsonb)));
        v_lines := v_lines || to_jsonb('Template status synced: ' || COALESCE(v_sync->>'updated', '0') || ' updated.')
                   || COALESCE((SELECT jsonb_agg(to_jsonb(t.template_name || ': ' || t.approval_status) ORDER BY t.template_name)
                                  FROM wa.whatsapp_templates t JOIN wa.whatsapp_accounts a USING (account_id)
                                 WHERE a.clinic_id = v_clinic AND a.environment = v_env), '[]'::jsonb);
      ELSE
        v_lines := v_lines || to_jsonb('Template status: could not read (' || v_err || ')'); v_ok := false;
      END IF;
    ELSIF r->>'kind' = 'submit' THEN
      v_rec := wa.fn_record_template_submission(jsonb_build_object('template_id', r->'template_id',
                 'meta_template_id', CASE WHEN v_err IS NULL THEN b->>'id' END, 'status', b->>'status', 'error', v_err));
      v_lines := v_lines || to_jsonb(r->>'name' || ': ' || CASE WHEN (v_rec->>'submitted')::boolean THEN 'submitted → ' || (v_rec->>'status') ELSE 'FAILED (' || COALESCE(v_err, 'no id returned') || ')' END);
      v_ok := v_ok AND (v_rec->>'submitted')::boolean IS TRUE;
    ELSIF r->>'kind' = 'edit' THEN
      IF v_err IS NULL AND (b->>'success')::boolean IS TRUE THEN
        UPDATE wa.whatsapp_templates SET approval_status = 'PENDING', rejection_reason = NULL, last_synced_at = now()
         WHERE template_id = (r->>'template_id')::bigint;
        v_lines := v_lines || to_jsonb(r->>'name' || ': new text sent → PENDING (Meta reviews it again)');
      ELSE
        v_lines := v_lines || to_jsonb(r->>'name' || ': edit FAILED (' || COALESCE(v_err, 'unexpected answer') || ')'); v_ok := false;
      END IF;
    END IF;
  END LOOP;
  PERFORM wa.audit(v_clinic, 'platform_admin', 'whatsapp_setup_' || COALESCE(p->>'action', '?'), 'clinic', v_clinic::text,
                   jsonb_build_object('environment', v_env, 'ok', v_ok, 'calls', jsonb_array_length(COALESCE(p->'results', '[]'::jsonb))));
  RETURN jsonb_build_object('ok', v_ok, 'action', p->>'action', 'clinic_id', v_clinic, 'environment', v_env, 'report', v_lines);
END $$;

-- 2026-11-28 privacy: WhatsApp AI chat text (what the patient wrote, the AI's reply, the working messages) is
-- emptied after retention_days.ai_chat (default = inbound_text, 30 days), like inbound message text.
-- Called by wa.fn_cleanup (nightly). Counts and statuses stay for the dashboard numbers.
CREATE OR REPLACE FUNCTION wa.fn_cleanup_ai() RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = wa, pg_temp AS $$
DECLARE r jsonb := COALESCE(wa.setting('retention_days'), '{}'::jsonb); n int;
BEGIN
  UPDATE wa.ai_turns SET user_content = '[deleted after retention period]', system_text = '', messages = '[]'::jsonb,
                         tool_calls = '[]'::jsonb, reply_text = NULL, pending = NULL
   WHERE user_content <> '[deleted after retention period]'
     AND started_at < now() - make_interval(days => COALESCE((r->>'ai_chat')::int, (r->>'inbound_text')::int, 30));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION wa.fn_cleanup_ai() FROM PUBLIC;

INSERT INTO wa.schema_migrations(version) VALUES ('002b_ai_receptionist') ON CONFLICT DO NOTHING;
COMMIT;
