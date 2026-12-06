-- =====================================================================
-- Seed data for the multi-clinic platform:
--   1. platform default settings (every clinic inherits these)
--   2. the platform template catalog (copied to each connected number)
--   3. the PILOT clinic (Dr Ravi & Dr Ram), onboarded through the same
--      wa.fn_platform_action() API that every new clinic uses
--   4. ONE safe test patient for the pilot clinic
-- Re-runnable: existing rows are left alone. No secrets in this file.
-- =====================================================================
BEGIN;

-- 1) Platform defaults. Clinics override only what they change (wa.automation_settings).
INSERT INTO wa.platform_settings (setting_key, setting_value, description)
SELECT k, v::jsonb, d FROM (VALUES
  ('messaging_environment',        '"DRY_RUN"', 'PLATFORM CAP: DRY_RUN | TEST_API | LIVE. No clinic can go higher than this.'),
  ('live_messaging_enabled',       'false',     'PLATFORM master switch for LIVE. Each clinic also needs its own authorize_live.'),
  ('test_recipient_allowlist',     '[]',        'Default TEST_API allow-list (clinics normally set their own).'),
  ('allow_unsigned_webhooks',      'false',     'DEV ONLY. Never true on a public URL.'),
  ('dispatcher_enabled',           'true',      'Kill switch for WA-21 (all clinics).'),
  ('dispatcher_batch_size',        '25',        'Jobs claimed per dispatcher run.'),
  ('dispatcher_lease_seconds',     '600',       'How long a claimed job is reserved before recovery.'),
  ('max_attempts',                 '5',         'Max send attempts per job (retryable errors only).'),
  ('retry_backoff_base_seconds',   '60',        'Backoff = base * 2^(attempt-1), +/-20% jitter.'),
  ('retry_backoff_max_seconds',    '3600',      'Backoff cap.'),
  ('uncertain_after_seconds',      '120',       'A send still "sending" after this long is treated as uncertain.'),
  ('reminder_offsets_minutes',     '{"reminder_24h":1440,"reminder_2h":120}', 'Minutes before the appointment.'),
  ('reminder_past_due_policy',     '"skip"',    'skip | send_now — what to do if a reminder time has already passed when booked.'),
  ('reminder_min_lead_minutes',    '60',        'send_now only if the appointment is at least this far away.'),
  ('job_max_lateness_minutes',     '{"reminder_24h":240,"reminder_2h":45,"post_visit_followup":1440,"feedback_request":2880}', 'Skip a job that is this late (e.g. n8n was down).'),
  ('quiet_hours',                  '{"enabled":true,"start":"21:00","end":"08:00","shift_earlier":["reminder_24h"],"shift_later":["post_visit_followup","feedback_request"]}', 'Clinic-local quiet hours. 2h reminders are never shifted.'),
  ('followup',                     '{"enabled":true,"delay_hours":2,"min_interval_days":7}', 'WA-31 post-visit message (asks when to come back): 2 h after the visit, while the doctor''s words are fresh.'),
  ('feedback',                     '{"enabled":false,"delay_hours":48,"min_interval_days":30,"link":""}', 'WA-32 feedback (MARKETING category; needs separate consent).'),
  ('inbound_auto_replies_enabled', 'true',      'Fixed acknowledgements only (reply_texts). No AI replies.'),
  ('inbound_store_text',           'true',      'Keep patient message text for staff (purged after retention_days.inbound_text).'),
  ('handoff_ack_cooldown_hours',   '12',        'At most one "team will reply" message per patient in this window.'),
  ('reply_texts',                  '{"opt_out_ack":"You have been unsubscribed from WhatsApp messages from {clinic_name}. Reply START to subscribe again.","opt_in_ack":"Thank you. You will now receive appointment updates from {clinic_name} on WhatsApp. Reply STOP to unsubscribe.","confirm_ack":"Thank you for confirming. We look forward to seeing you.","handoff_ack":"Thank you for your message. Our clinic team will reply soon. For anything urgent please call {clinic_phone}. In an emergency, call 112."}', 'Fixed service-window replies.'),
  ('retention_days',               '{"webhook_payloads":30,"inbound_text":30,"message_log_phone":180,"webhook_events":90,"audit_logs":365}', 'Retention policy used by fn_cleanup (platform-wide).'),
  ('admin_alert_email',            '""',        'PLATFORM operator email for platform alerts (needs SMTP credential).'),
  ('staff_alert_email',            '""',        'Default clinic staff email for "patient needs staff" alerts (clinics set their own).'),
  ('reply_buttons',                '{"enabled":true,"cancel_mode":"auto","reschedule_mode":"link","reschedule_base_url":"https://cal.com/reschedule/"}', 'Reminder quick-reply buttons. cancel_mode auto|staff, reschedule_mode link|staff.')
) AS s(k, v, d)
ON CONFLICT (setting_key) DO NOTHING;

-- 2026-11-14: new fixed replies for button taps. Existing (possibly customised) texts win; only missing keys are added.
UPDATE wa.platform_settings
   SET setting_value = '{"reschedule_link":"To choose a new time for your appointment, open this link: {reschedule_link}","cancel_staff_ack":"Thank you. We have told {clinic_name} that you want to cancel. The clinic will confirm shortly. For anything urgent please call {clinic_phone}.","reschedule_staff_ack":"Thank you. {clinic_name} will contact you to find a new time. For anything urgent please call {clinic_phone}.","appointment_not_active":"This appointment is no longer active. For help please call {clinic_phone}.","cancel_failed":"Sorry, we could not cancel your appointment automatically. The clinic team has been told and will help you. For anything urgent please call {clinic_phone}."}'::jsonb || setting_value, updated_at = now()
 WHERE setting_key = 'reply_texts';

-- 2026-11-19: FOLLOW-UP TRACKING, daily reception call list and the monthly message budget.
INSERT INTO wa.platform_settings (setting_key, setting_value, description)
SELECT k, v::jsonb, d FROM (VALUES
  ('followup_tracking', '{"enabled":true,"remind_days_before":2,"last_call_days_after":1,"call_list_days_after":3,"send_time":"10:00","call_list_hour":10,"max_call_list_entries":25}',
   'Patient taps when the doctor wants them back → reminder before the date → one last reminder if not booked → daily reception call list.'),
  ('staff_whatsapp_numbers', '[]', 'Clinic reception WhatsApp number(s) that get the daily follow-up call list. Only these numbers can receive staff messages.'),
  ('message_budget', '{"monthly_limit":null,"alert_at_percent":80,"optional_types":["feedback_request","followup_last_call"]}',
   'Per-clinic monthly WhatsApp template limit. When reached, only OPTIONAL messages pause; confirmations, reminders and cancellations always go.')
) AS s(k, v, d)
ON CONFLICT (setting_key) DO NOTHING;
UPDATE wa.platform_settings
   SET setting_value = '{"followup_set":"Thank you! We will remind you a few days before your next visit, around {followup_date}. Reply STOP to unsubscribe.","followup_not_needed":"Thank you for letting us know. Wishing you good health! 🙏","followup_already_booked":"Good news: your next visit is already booked for {followup_date}. See you then! To change it, please call {clinic_phone}."}'::jsonb || setting_value, updated_at = now()
 WHERE setting_key = 'reply_texts';
UPDATE wa.platform_settings
   SET setting_value = '{"followup_reminder":1440,"followup_last_call":1440}'::jsonb || setting_value, updated_at = now()
 WHERE setting_key = 'job_max_lateness_minutes';

-- 2026-11-20: post-visit message 2 h after the visit (was 24 h). Only changes the untouched platform default.
UPDATE wa.platform_settings SET setting_value = jsonb_set(setting_value, '{delay_hours}', '2'), updated_at = now()
 WHERE setting_key = 'followup' AND (setting_value->>'delay_hours')::int = 24;

-- 2026-11-23: STAFF ALERTS. A patient's WhatsApp message that needs a person → reception gets a WhatsApp list
-- (WA-23, never at night). The patient's reply now says the team will CALL them, and points to the clinic number
-- (the voice receptionist answers and transfers to a person). Only the untouched old default text is changed.
INSERT INTO wa.platform_settings (setting_key, setting_value, description)
VALUES ('staff_alerts', '{"enabled":true,"max_age_hours":24,"max_entries":10}',
        'WA-23: patients whose WhatsApp message needs a person → one WhatsApp list to staff_whatsapp_numbers. Not during quiet hours.')
ON CONFLICT (setting_key) DO NOTHING;
UPDATE wa.platform_settings
   SET setting_value = jsonb_set(setting_value, '{handoff_ack}',
         to_jsonb('Thank you for your message. Our clinic team will call you back soon. You can also call us now on {clinic_phone}; our assistant will connect you to the team. In an emergency, call 112.'::text)),
       updated_at = now()
 WHERE setting_key = 'reply_texts'
   AND setting_value->>'handoff_ack' = 'Thank you for your message. Our clinic team will reply soon. For anything urgent please call {clinic_phone}. In an emergency, call 112.';

-- 2) Template catalog. Variable ORDER = {{1}}, {{2}}, ... (must match templates/meta-templates.json)
INSERT INTO wa.template_catalog (message_type, template_name, language, category, body_text, variable_names, variable_examples, test_only)
VALUES
  ('connectivity_test', 'hello_world', 'en_US', 'UTILITY',
   'Hello World (Meta sample template)', ARRAY[]::text[], ARRAY[]::text[], true),

  ('appointment_confirmation', 'appointment_confirmation', 'en', 'UTILITY',
   'Hello {{1}}, your appointment with {{2}} at {{3}} is confirmed for {{4}} at {{5}}. To change it, please contact the clinic. Reply STOP to stop WhatsApp updates.',
   ARRAY['patient_first_name','doctor_name','clinic_name','appointment_date','appointment_time'],
   ARRAY['Asha','Dr Ravi','Sunrise Clinic','Mon, 10 Nov 2026','10:30 AM'], false),

  ('appointment_reminder_24h', 'appointment_reminder_24h', 'en', 'UTILITY',
   'Hello {{1}}, this is a reminder of your appointment with {{2}} at {{3}} on {{4}} at {{5}}. If you cannot attend, please contact the clinic.',
   ARRAY['patient_first_name','doctor_name','clinic_name','appointment_date','appointment_time'],
   ARRAY['Asha','Dr Ravi','Sunrise Clinic','Mon, 10 Nov 2026','10:30 AM'], false),

  ('appointment_reminder_2h', 'appointment_reminder_2h', 'en', 'UTILITY',
   'Hello {{1}}, your appointment with {{2}} at {{3}} is today at {{4}}. Please arrive a few minutes early.',
   ARRAY['patient_first_name','doctor_name','clinic_name','appointment_time'],
   ARRAY['Asha','Dr Ravi','Sunrise Clinic','10:30 AM'], false),

  ('appointment_cancelled', 'appointment_cancelled', 'en', 'UTILITY',
   'Hello {{1}}, your appointment with {{2}} at {{3}} on {{4}} at {{5}} has been cancelled. To book again, please contact the clinic.',
   ARRAY['patient_first_name','doctor_name','clinic_name','appointment_date','appointment_time'],
   ARRAY['Asha','Dr Ravi','Sunrise Clinic','Mon, 10 Nov 2026','10:30 AM'], false),

  ('appointment_rescheduled', 'appointment_rescheduled', 'en', 'UTILITY',
   'Hello {{1}}, your appointment with {{2}} at {{3}} has been moved to {{4}} at {{5}}. Your earlier time is no longer booked.',
   ARRAY['patient_first_name','doctor_name','clinic_name','appointment_date','appointment_time'],
   ARRAY['Asha','Dr Ravi','Sunrise Clinic','Wed, 12 Nov 2026','4:00 PM'], false),

  ('post_visit_followup', 'post_visit_followup', 'en', 'UTILITY',
   'Hello {{1}}, thank you for visiting {{2}} for your appointment with {{3}}. If you have questions about your visit or need a follow-up appointment, please contact the clinic.',
   ARRAY['patient_first_name','clinic_name','doctor_name'],
   ARRAY['Asha','Sunrise Clinic','Dr Ravi'], false),

  ('feedback_request', 'feedback_request', 'en', 'MARKETING',
   'Hello {{1}}, we hope your visit to {{2}} went well. You can share quick feedback here: {{3}} Thank you for your time.',
   ARRAY['patient_first_name','clinic_name','feedback_link'],
   ARRAY['Asha','Sunrise Clinic','https://example.com/feedback'], false)
ON CONFLICT (template_name, language) DO NOTHING;
-- The first set above is 'classic': still used where already approved, never copied to new numbers.
UPDATE wa.template_catalog SET style = 'meta_sample' WHERE template_name = 'hello_world';
UPDATE wa.template_catalog SET style = 'classic', active = false WHERE style = 'classic' AND template_name <> 'hello_world';

-- 2b) Current templates: two styles per message (each clinic chooses one).
-- BEGIN GENERATED CATALOG (tools/gen-templates.mjs)
INSERT INTO wa.template_catalog (message_type, template_name, language, category, style, body_text, variable_names, variable_examples, buttons)
VALUES
  ('appointment_confirmation', 'appointment_confirmation_professional', 'en', 'UTILITY', 'professional',
   'Dear {{1}},

Your appointment has been *confirmed*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Date:* {{4}}
*Time:* {{5}}
*Directions:* {{6}}

Please arrive 10 minutes early. To reschedule or cancel, call {{7}}.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','clinic_name','appointment_date','appointment_time','clinic_maps_link','clinic_phone']::text[],
   ARRAY['Asha','Dr Ravi','Sunrise Clinic','Mon, 10 Nov 2026','10:30 AM','https://maps.app.goo.gl/SunriseClinic','+91 80 1234 5678']::text[],
   '[]'::jsonb),
  ('appointment_confirmation', 'appointment_confirmation_friendly', 'en', 'UTILITY', 'friendly',
   'Hello {{1}},

Your appointment is *confirmed* ✅

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
📅 *Date:* {{4}}
🕐 *Time:* {{5}}
📍 *Directions:* {{6}}

Please arrive 10 minutes early. To reschedule or cancel, call {{7}}.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','clinic_name','appointment_date','appointment_time','clinic_maps_link','clinic_phone']::text[],
   ARRAY['Asha','Dr Ravi','Sunrise Clinic','Mon, 10 Nov 2026','10:30 AM','https://maps.app.goo.gl/SunriseClinic','+91 80 1234 5678']::text[],
   '[]'::jsonb),
  ('appointment_reminder_24h', 'appointment_reminder_24h_professional', 'en', 'UTILITY', 'professional',
   'Dear {{1}},

This is a reminder of your *upcoming appointment*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Date:* {{4}}
*Time:* {{5}}
*Directions:* {{6}}

If you are unable to attend, please call {{7}} so the slot can be offered to another patient.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','clinic_name','appointment_date','appointment_time','clinic_maps_link','clinic_phone']::text[],
   ARRAY['Asha','Dr Ravi','Sunrise Clinic','Mon, 10 Nov 2026','10:30 AM','https://maps.app.goo.gl/SunriseClinic','+91 80 1234 5678']::text[],
   '[]'::jsonb),
  ('appointment_reminder_24h', 'appointment_reminder_24h_friendly', 'en', 'UTILITY', 'friendly',
   'Hello {{1}},

A friendly reminder of your upcoming appointment ⏰

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
📅 *Date:* {{4}}
🕐 *Time:* {{5}}
📍 *Directions:* {{6}}

Can''t make it? Please call {{7}} so we can offer your slot to another patient.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','clinic_name','appointment_date','appointment_time','clinic_maps_link','clinic_phone']::text[],
   ARRAY['Asha','Dr Ravi','Sunrise Clinic','Mon, 10 Nov 2026','10:30 AM','https://maps.app.goo.gl/SunriseClinic','+91 80 1234 5678']::text[],
   '[]'::jsonb),
  ('appointment_reminder_2h', 'appointment_reminder_2h_professional', 'en', 'UTILITY', 'professional',
   'Dear {{1}},

Your appointment is *today*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Time:* {{4}}

Please arrive a few minutes early. If you are running late, call {{5}}.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','clinic_name','appointment_time','clinic_phone']::text[],
   ARRAY['Asha','Dr Ravi','Sunrise Clinic','10:30 AM','+91 80 1234 5678']::text[],
   '[]'::jsonb),
  ('appointment_reminder_2h', 'appointment_reminder_2h_friendly', 'en', 'UTILITY', 'friendly',
   'Hello {{1}},

See you soon! Your appointment is *today* 🗓️

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
🕐 *Time:* {{4}}

Please arrive a few minutes early. Running late? Call {{5}}.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','clinic_name','appointment_time','clinic_phone']::text[],
   ARRAY['Asha','Dr Ravi','Sunrise Clinic','10:30 AM','+91 80 1234 5678']::text[],
   '[]'::jsonb),
  ('appointment_cancelled', 'appointment_cancelled_professional', 'en', 'UTILITY', 'professional',
   'Dear {{1}},

Your appointment has been *cancelled*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Date:* {{4}}
*Time:* {{5}}

To book a new appointment, please call {{6}}.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','clinic_name','appointment_date','appointment_time','clinic_phone']::text[],
   ARRAY['Asha','Dr Ravi','Sunrise Clinic','Mon, 10 Nov 2026','10:30 AM','+91 80 1234 5678']::text[],
   '[]'::jsonb),
  ('appointment_cancelled', 'appointment_cancelled_friendly', 'en', 'UTILITY', 'friendly',
   'Hello {{1}},

Your appointment has been *cancelled* ❌

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
📅 *Date:* {{4}}
🕐 *Time:* {{5}}

Would you like a new time? Call us on {{6}} and we''ll be happy to help.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','clinic_name','appointment_date','appointment_time','clinic_phone']::text[],
   ARRAY['Asha','Dr Ravi','Sunrise Clinic','Mon, 10 Nov 2026','10:30 AM','+91 80 1234 5678']::text[],
   '[]'::jsonb),
  ('appointment_rescheduled', 'appointment_rescheduled_professional', 'en', 'UTILITY', 'professional',
   'Dear {{1}},

Your appointment has been *rescheduled*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*New date:* {{4}}
*New time:* {{5}}

Your previous slot is no longer booked. For any questions, call {{6}}.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','clinic_name','appointment_date','appointment_time','clinic_phone']::text[],
   ARRAY['Asha','Dr Ravi','Sunrise Clinic','Wed, 12 Nov 2026','4:00 PM','+91 80 1234 5678']::text[],
   '[]'::jsonb),
  ('appointment_rescheduled', 'appointment_rescheduled_friendly', 'en', 'UTILITY', 'friendly',
   'Hello {{1}},

Your appointment has been *rescheduled* 🔄

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
📅 *New date:* {{4}}
🕐 *New time:* {{5}}

Your earlier slot is no longer booked. Questions? Call {{6}}.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','clinic_name','appointment_date','appointment_time','clinic_phone']::text[],
   ARRAY['Asha','Dr Ravi','Sunrise Clinic','Wed, 12 Nov 2026','4:00 PM','+91 80 1234 5678']::text[],
   '[]'::jsonb),
  ('post_visit_followup', 'post_visit_followup_professional', 'en', 'UTILITY', 'professional',
   'Dear {{1}},

Thank you for visiting {{2}} for your appointment with {{3}}.

If you have any questions about your visit or need a follow-up appointment, please call {{4}}.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','clinic_name','doctor_name','clinic_phone']::text[],
   ARRAY['Asha','Sunrise Clinic','Dr Ravi','+91 80 1234 5678']::text[],
   '[]'::jsonb),
  ('post_visit_followup', 'post_visit_followup_friendly', 'en', 'UTILITY', 'friendly',
   'Hello {{1}},

Thank you for visiting {{2}} 🙏 We hope your appointment with {{3}} went well.

If you have any questions about your visit or need a follow-up appointment, call us on {{4}}.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','clinic_name','doctor_name','clinic_phone']::text[],
   ARRAY['Asha','Sunrise Clinic','Dr Ravi','+91 80 1234 5678']::text[],
   '[]'::jsonb),
  ('feedback_request', 'feedback_request_professional', 'en', 'MARKETING', 'professional',
   'Dear {{1}},

Thank you for choosing {{2}}.

We would value your feedback on your recent visit. It takes less than a minute:
{{3}}

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','clinic_name','feedback_link']::text[],
   ARRAY['Asha','Sunrise Clinic','https://example.com/feedback']::text[],
   '[]'::jsonb),
  ('feedback_request', 'feedback_request_friendly', 'en', 'MARKETING', 'friendly',
   'Hello {{1}},

Thank you for choosing {{2}} 💙

How was your visit? Your feedback helps us care for you better, and it takes less than a minute:
👉 {{3}}

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','clinic_name','feedback_link']::text[],
   ARRAY['Asha','Sunrise Clinic','https://example.com/feedback']::text[],
   '[]'::jsonb),
  ('appointment_reminder_24h', 'appointment_reminder_24h_professional_btn', 'en', 'UTILITY', 'professional',
   'Dear {{1}},

This is a reminder of your *upcoming appointment*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Date:* {{4}}
*Time:* {{5}}
*Directions:* {{6}}

Please tap *Confirm* if you will attend. Tap *Reschedule* to choose another time or *Cancel* if you cannot come. For help, call {{7}}.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','clinic_name','appointment_date','appointment_time','clinic_maps_link','clinic_phone']::text[],
   ARRAY['Asha','Dr Ravi','Sunrise Clinic','Mon, 10 Nov 2026','10:30 AM','https://maps.app.goo.gl/SunriseClinic','+91 80 1234 5678']::text[],
   '[{"text":"Confirm","action":"CONFIRM"},{"text":"Reschedule","action":"RESCHEDULE"},{"text":"Cancel","action":"CANCEL"}]'::jsonb),
  ('appointment_reminder_24h', 'appointment_reminder_24h_friendly_btn', 'en', 'UTILITY', 'friendly',
   'Hello {{1}},

A friendly reminder of your upcoming appointment ⏰

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
📅 *Date:* {{4}}
🕐 *Time:* {{5}}
📍 *Directions:* {{6}}

Will you be there? Tap *Confirm* ✅, or *Reschedule* / *Cancel* below. Need help? Call {{7}}.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','clinic_name','appointment_date','appointment_time','clinic_maps_link','clinic_phone']::text[],
   ARRAY['Asha','Dr Ravi','Sunrise Clinic','Mon, 10 Nov 2026','10:30 AM','https://maps.app.goo.gl/SunriseClinic','+91 80 1234 5678']::text[],
   '[{"text":"Confirm","action":"CONFIRM"},{"text":"Reschedule","action":"RESCHEDULE"},{"text":"Cancel","action":"CANCEL"}]'::jsonb),
  ('appointment_reminder_2h', 'appointment_reminder_2h_professional_btn', 'en', 'UTILITY', 'professional',
   'Dear {{1}},

Your appointment is *today*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Time:* {{4}}

Please tap *Confirm* if you are coming. If your plans have changed, tap *Reschedule* or *Cancel*. For help, call {{5}}.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','clinic_name','appointment_time','clinic_phone']::text[],
   ARRAY['Asha','Dr Ravi','Sunrise Clinic','10:30 AM','+91 80 1234 5678']::text[],
   '[{"text":"Confirm","action":"CONFIRM"},{"text":"Reschedule","action":"RESCHEDULE"},{"text":"Cancel","action":"CANCEL"}]'::jsonb),
  ('appointment_reminder_2h', 'appointment_reminder_2h_friendly_btn', 'en', 'UTILITY', 'friendly',
   'Hello {{1}},

See you soon! Your appointment is *today* 🗓️

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
🕐 *Time:* {{4}}

On your way? Tap *Confirm* ✅. Plans changed? Tap *Reschedule* or *Cancel*. Need help? Call {{5}}.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','clinic_name','appointment_time','clinic_phone']::text[],
   ARRAY['Asha','Dr Ravi','Sunrise Clinic','10:30 AM','+91 80 1234 5678']::text[],
   '[{"text":"Confirm","action":"CONFIRM"},{"text":"Reschedule","action":"RESCHEDULE"},{"text":"Cancel","action":"CANCEL"}]'::jsonb),
  ('post_visit_followup', 'post_visit_followup_professional_btn_v2', 'en', 'UTILITY', 'professional',
   'Dear {{1}},

Thank you for visiting {{2}}.

*When did {{3}} ask you to come back for your follow-up visit?*

Tap an option below 👇 and we will remind you before the date, so you don''t miss it. If no follow-up visit is needed, tap *No visit needed*.

For any questions, call {{4}}.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','clinic_name','doctor_name','clinic_phone']::text[],
   ARRAY['Asha','Sunrise Clinic','Dr Ravi','+91 80 1234 5678']::text[],
   '[{"text":"1 week","action":"FU_WEEK"},{"text":"2 weeks","action":"FU_TWO_WEEKS"},{"text":"1 month","action":"FU_MONTH"},{"text":"3 months","action":"FU_THREE_MONTHS"},{"text":"No visit needed","action":"FU_NONE"}]'::jsonb),
  ('post_visit_followup', 'post_visit_followup_friendly_btn_v2', 'en', 'UTILITY', 'friendly',
   'Hello {{1}} 🙏 Thank you for visiting {{2}}.

📅 *When should you come back to see {{3}}?*

Tap below and we''ll remind you before your follow-up visit, so you never miss it. Not needed? Tap *No visit needed*.

Questions? Call us on {{4}}.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','clinic_name','doctor_name','clinic_phone']::text[],
   ARRAY['Asha','Sunrise Clinic','Dr Ravi','+91 80 1234 5678']::text[],
   '[{"text":"1 week","action":"FU_WEEK"},{"text":"2 weeks","action":"FU_TWO_WEEKS"},{"text":"1 month","action":"FU_MONTH"},{"text":"3 months","action":"FU_THREE_MONTHS"},{"text":"No visit needed","action":"FU_NONE"}]'::jsonb),
  ('followup_reminder', 'followup_reminder_professional', 'en', 'UTILITY', 'professional',
   'Dear {{1}},

{{2}} asked you to come back for a follow-up visit around *{{3}}* at {{4}}.

Please book a time that suits you here: {{5}}

You can also call {{6}}. If you no longer need this visit, tap *No visit needed*.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','followup_due_date','clinic_name','booking_link','clinic_phone']::text[],
   ARRAY['Asha','Dr Ravi','Mon, 24 Nov 2026','Sunrise Clinic','https://cal.com/sunrise-clinic/dr-ravi','+91 80 1234 5678']::text[],
   '[{"text":"No visit needed","action":"FU_NONE"}]'::jsonb),
  ('followup_reminder', 'followup_reminder_friendly', 'en', 'UTILITY', 'friendly',
   'Hello {{1}},

A quick reminder 🗓️ {{2}} asked you to come back for a follow-up visit around *{{3}}* at {{4}}.

📅 Book a time that suits you: {{5}}

Or call us on {{6}}. No longer needed? Tap *No visit needed*.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','followup_due_date','clinic_name','booking_link','clinic_phone']::text[],
   ARRAY['Asha','Dr Ravi','Mon, 24 Nov 2026','Sunrise Clinic','https://cal.com/sunrise-clinic/dr-ravi','+91 80 1234 5678']::text[],
   '[{"text":"No visit needed","action":"FU_NONE"}]'::jsonb),
  ('followup_last_call', 'followup_last_call_professional', 'en', 'UTILITY', 'professional',
   'Dear {{1}},

Your follow-up visit with {{2}} was due around *{{3}}* at {{4}}, and we have not seen a booking yet.

Please book a time here: {{5}}

Or call {{6}}. If you no longer need this visit, tap *No visit needed*. This is our last reminder.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','followup_due_date','clinic_name','booking_link','clinic_phone']::text[],
   ARRAY['Asha','Dr Ravi','Mon, 24 Nov 2026','Sunrise Clinic','https://cal.com/sunrise-clinic/dr-ravi','+91 80 1234 5678']::text[],
   '[{"text":"No visit needed","action":"FU_NONE"}]'::jsonb),
  ('followup_last_call', 'followup_last_call_friendly_v2', 'en', 'UTILITY', 'friendly',
   'Hello {{1}},

Just a reminder 🗓️ Your follow-up visit with {{2}} was due around *{{3}}* at {{4}}.

📅 Book a time that suits you: {{5}}

Or call us on {{6}}. No longer needed? Tap *No visit needed*. This is the last reminder for this visit.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','followup_due_date','clinic_name','booking_link','clinic_phone']::text[],
   ARRAY['Asha','Dr Ravi','Mon, 24 Nov 2026','Sunrise Clinic','https://cal.com/sunrise-clinic/dr-ravi','+91 80 1234 5678']::text[],
   '[{"text":"No visit needed","action":"FU_NONE"}]'::jsonb),
  ('staff_call_list', 'staff_call_list_professional', 'en', 'UTILITY', 'professional',
   'Good morning, {{1}} team.

Patients to call today: {{2}}. They were asked to come back for a follow-up visit, received our WhatsApp reminders, and have not booked yet:

{{3}}

This list is sent automatically once a day.',
   ARRAY['clinic_name','call_count','call_list']::text[],
   ARRAY['Sunrise Clinic','2','1) Asha, +91 98765 43210, Dr Ravi, due Mon 24 Nov | 2) Kiran, +91 98765 11111, Dr Ravi, due Tue 25 Nov']::text[],
   '[]'::jsonb),
  ('staff_patient_needs_help', 'staff_patient_needs_help_professional', 'en', 'UTILITY', 'professional',
   'Hello {{1}} team.

Patients waiting for a call back: {{2}}. Their WhatsApp message needs a person:

{{3}}

Please call them back soon. They were told the clinic team will call them. This message is sent automatically.',
   ARRAY['clinic_name','help_count','help_list']::text[],
   ARRAY['Sunrise Clinic','2','1) Asha, +919876543210, 7:05 PM: "Can I bring my mother to the same appointment?" | 2) Kiran, +919876511111, 7:40 PM: "Is parking available near the clinic?"']::text[],
   '[]'::jsonb),
  ('doctor_unavailable', 'doctor_unavailable_professional', 'en', 'UTILITY', 'professional',
   'Dear {{1}},

We are sorry. {{2}} is not available because of an urgent reason, so your appointment on *{{3}}* at *{{4}}* has been cancelled.

Please choose a new time here: {{5}}

Or call us on {{6}}. You can also reply to this message and our team will call you back.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','appointment_date','appointment_time','booking_link','clinic_phone']::text[],
   ARRAY['Asha','Dr Ravi','Mon, 10 Nov 2026','10:30 AM','https://cal.com/sunrise-clinic/dr-ravi','+91 80 1234 5678']::text[],
   '[]'::jsonb),
  ('doctor_running_late', 'doctor_running_late_professional', 'en', 'UTILITY', 'professional',
   'Dear {{1}},

{{2}} is running about *{{3}} minutes* late today, so your appointment at *{{4}}* will start a little later.

You can still come as planned. If the new time does not suit you, choose another time here: {{5}}

We are sorry for the wait.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','delay_minutes','appointment_time','reschedule_link']::text[],
   ARRAY['Asha','Dr Ravi','30','10:30 AM','https://cal.com/reschedule/abc123']::text[],
   '[]'::jsonb),
  ('doctor_running_late', 'doctor_running_late_friendly', 'en', 'UTILITY', 'friendly',
   'Hello {{1}},

Quick update ⏰ {{2}} is running about *{{3}} minutes* late today, so your appointment at *{{4}}* will start a little later.

You can still come as planned. If that does not suit you, pick another time here: {{5}}

Sorry for the wait 🙏

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','delay_minutes','appointment_time','reschedule_link']::text[],
   ARRAY['Asha','Dr Ravi','30','10:30 AM','https://cal.com/reschedule/abc123']::text[],
   '[]'::jsonb),
  ('clinic_closed', 'clinic_closed_professional', 'en', 'UTILITY', 'professional',
   'Dear {{1}},

We are sorry. {{2}} is closed on *{{3}}* because of an unexpected reason, so your appointment at *{{4}}* has been cancelled.

Please choose a new time here: {{5}}

Or call us on {{6}}. You can also reply to this message and our team will call you back.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','clinic_name','appointment_date','appointment_time','booking_link','clinic_phone']::text[],
   ARRAY['Asha','Sunrise Clinic','Mon, 10 Nov 2026','10:30 AM','https://cal.com/sunrise-clinic/dr-ravi','+91 80 1234 5678']::text[],
   '[]'::jsonb),
  ('clinic_closed', 'clinic_closed_friendly', 'en', 'UTILITY', 'friendly',
   'Hello {{1}},

We are very sorry 🙏 {{2}} is closed on *{{3}}* because of an unexpected reason, so your appointment at *{{4}}* has been cancelled.

📅 Please pick a new time here: {{5}}

Or call us on {{6}}. You can also reply here and our team will call you back.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','clinic_name','appointment_date','appointment_time','booking_link','clinic_phone']::text[],
   ARRAY['Asha','Sunrise Clinic','Mon, 10 Nov 2026','10:30 AM','https://cal.com/sunrise-clinic/dr-ravi','+91 80 1234 5678']::text[],
   '[]'::jsonb),
  ('appointment_missed', 'appointment_missed_professional', 'en', 'UTILITY', 'professional',
   'Dear {{1}},

We missed you at your appointment with {{2}} today at {{3}}.

If you still need a visit, please book a new time here: {{4}}

Or call us on {{5}}.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','appointment_time','booking_link','clinic_phone']::text[],
   ARRAY['Asha','Dr Ravi','10:30 AM','https://cal.com/sunrise-clinic/dr-ravi','+91 80 1234 5678']::text[],
   '[]'::jsonb),
  ('appointment_missed', 'appointment_missed_friendly', 'en', 'UTILITY', 'friendly',
   'Hello {{1}},

We missed you at your appointment with {{2}} today at {{3}}.

📅 If you still need a visit, book a new time here: {{4}}

Or call us on {{5}}. Take care 🙏

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','appointment_time','booking_link','clinic_phone']::text[],
   ARRAY['Asha','Dr Ravi','10:30 AM','https://cal.com/sunrise-clinic/dr-ravi','+91 80 1234 5678']::text[],
   '[]'::jsonb),
  ('doctor_unavailable', 'doctor_unavailable_friendly', 'en', 'UTILITY', 'friendly',
   'Hello {{1}},

We are very sorry 🙏 {{2}} had to leave because of an urgent reason, so your appointment on *{{3}}* at *{{4}}* has been cancelled.

📅 Please pick a new time here: {{5}}

Or call us on {{6}}. You can also reply here and our team will call you back.

Reply STOP to unsubscribe.',
   ARRAY['patient_first_name','doctor_name','appointment_date','appointment_time','booking_link','clinic_phone']::text[],
   ARRAY['Asha','Dr Ravi','Mon, 10 Nov 2026','10:30 AM','https://cal.com/sunrise-clinic/dr-ravi','+91 80 1234 5678']::text[],
   '[]'::jsonb)
ON CONFLICT (template_name, language) DO UPDATE
  SET message_type = EXCLUDED.message_type, category = EXCLUDED.category, style = EXCLUDED.style, body_text = EXCLUDED.body_text,
      variable_names = EXCLUDED.variable_names, variable_examples = EXCLUDED.variable_examples, buttons = EXCLUDED.buttons, active = true;
-- END GENERATED CATALOG

-- 3) Pilot clinic. EDIT clinic_name / clinic_phone_display before TEST_API sends.
--    The staff token generated here is discarded: create a usable one later with
--    wa.fn_platform_action('{"action":"rotate_staff_token","clinic_slug":"pilot-clinic"}').
SELECT wa.fn_platform_action(jsonb_build_object(
  'action', 'onboard_clinic', 'actor', 'seed',
  'clinic_slug', 'pilot-clinic', 'clinic_name', 'Clinic Name (edit me)', 'clinic_phone_display', '+91 00000 00000',
  'timezone', 'Asia/Kolkata', 'default_country_code', '91',
  'doctors', jsonb_build_array(
    jsonb_build_object('doctor_key', 'ravi', 'display_name', 'Dr Ravi', 'calcom_event_type_id', 7242057),
    jsonb_build_object('doctor_key', 'ram',  'display_name', 'Dr Ram',  'calcom_event_type_id', 1000001))))
WHERE NOT EXISTS (SELECT 1 FROM wa.clinic_config WHERE clinic_slug = 'pilot-clinic');

-- Meta TEST sender (verified 2026-11-08 via Graph API). Token is NOT stored here.
SELECT wa.fn_platform_action(jsonb_build_object(
  'action', 'register_whatsapp', 'actor', 'seed', 'clinic_slug', 'pilot-clinic', 'environment', 'TEST_API',
  'waba_id', '1111547874812779', 'phone_number_id', '9000000000000002', 'display_phone_number', '+1 555-143-0576'))
WHERE NOT EXISTS (SELECT 1 FROM wa.whatsapp_accounts WHERE phone_number_id = '9000000000000002');

-- Pilot test values for the new per-clinic fields (edit via platform action update_clinic_profile).
UPDATE wa.clinic_config SET clinic_maps_url = 'https://maps.google.com/?q=Pilot+Clinic'
 WHERE clinic_slug = 'pilot-clinic' AND clinic_maps_url IS NULL;
UPDATE wa.whatsapp_templates t SET style = 'meta_sample' WHERE template_name = 'hello_world' AND style <> 'meta_sample';
-- Give every connected number any catalog templates it does not have yet (both styles, as DRAFT).
SELECT wa.copy_catalog_templates(account_id, environment) FROM wa.whatsapp_accounts;

-- 4) One SAFE test patient. Number is the documentation sample; it is NOT in the
--    TEST_API allowlist, so it can only ever be used in DRY_RUN.
INSERT INTO wa.patients (clinic_id, full_name, phone_e164, email, is_test)
SELECT clinic_id, 'Test Patient', '919876543210', 'test.patient@example.com', true
  FROM wa.clinic_config WHERE clinic_slug = 'pilot-clinic'
ON CONFLICT (clinic_id, phone_e164) WHERE phone_e164 IS NOT NULL DO NOTHING;

INSERT INTO wa.patient_consents (patient_id, purpose, status, source, evidence, recorded_by)
SELECT p.patient_id, 'appointment_updates', 'granted', 'test', 'Seeded test patient', 'seed'
FROM wa.patients p JOIN wa.clinic_config c USING (clinic_id)
WHERE c.clinic_slug = 'pilot-clinic' AND p.phone_e164 = '919876543210'
  AND NOT EXISTS (SELECT 1 FROM wa.patient_consents x WHERE x.patient_id = p.patient_id);

-- 2026-11-24: EMERGENCY words on WhatsApp → this answer at once (also at night, also when auto-replies are off).
UPDATE wa.platform_settings
   SET setting_value = '{"emergency_ack":"If this is a medical emergency, please call 108 now or go to the nearest hospital emergency department. We have alerted the {clinic_name} team and they will call you as soon as possible."}'::jsonb || setting_value, updated_at = now()
 WHERE setting_key = 'reply_texts';

-- 2026-11-24: DPDP data requests on WhatsApp ("MY DATA" / "DELETE MY DATA").
UPDATE wa.platform_settings
   SET setting_value = '{"data_access_ack":"We have received your request for a copy of the information {clinic_name} holds about you. Our team will send it to you within 7 days. For questions call {clinic_phone}.","data_erasure_ack":"We have received your request to delete your information. The {clinic_name} team will confirm with you and complete it within 7 days. The clinic may have to keep some records that the law requires (for example medical records). To stop WhatsApp messages now, reply STOP."}'::jsonb || setting_value, updated_at = now()
 WHERE setting_key = 'reply_texts';

-- 2026-11-25: AI phone receptionist → clinic, and how long call transcripts are kept.
INSERT INTO wa.platform_settings (setting_key, setting_value, description)
VALUES ('voice_agents', '{"100001": "pilot-clinic"}', 'OmniDimension agent id → clinic slug (WA-27 stores each call for that clinic).')
ON CONFLICT (setting_key) DO NOTHING;
UPDATE wa.platform_settings SET setting_value = '{"voice_transcript":90}'::jsonb || setting_value, updated_at = now()
 WHERE setting_key = 'retention_days' AND NOT setting_value ? 'voice_transcript';

INSERT INTO wa.schema_migrations(version) VALUES ('003_seed') ON CONFLICT DO NOTHING;
COMMIT;
