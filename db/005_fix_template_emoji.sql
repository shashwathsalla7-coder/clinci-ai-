SET client_encoding TO 'UTF8';
BEGIN;
UPDATE wa.template_catalog SET body_text = $tpl$Dear {{1}},

Your appointment has been *confirmed*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Date:* {{4}}
*Time:* {{5}}
*Directions:* {{6}}

Please arrive 10 minutes early. To reschedule or cancel, call {{7}}.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'appointment_confirmation_professional' AND body_text IS DISTINCT FROM $tpl$Dear {{1}},

Your appointment has been *confirmed*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Date:* {{4}}
*Time:* {{5}}
*Directions:* {{6}}

Please arrive 10 minutes early. To reschedule or cancel, call {{7}}.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.whatsapp_templates SET body_text = $tpl$Dear {{1}},

Your appointment has been *confirmed*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Date:* {{4}}
*Time:* {{5}}
*Directions:* {{6}}

Please arrive 10 minutes early. To reschedule or cancel, call {{7}}.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'appointment_confirmation_professional' AND body_text IS DISTINCT FROM $tpl$Dear {{1}},

Your appointment has been *confirmed*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Date:* {{4}}
*Time:* {{5}}
*Directions:* {{6}}

Please arrive 10 minutes early. To reschedule or cancel, call {{7}}.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.template_catalog SET body_text = $tpl$Hello {{1}},

Your appointment is *confirmed* ✅

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
📅 *Date:* {{4}}
🕐 *Time:* {{5}}
📍 *Directions:* {{6}}

Please arrive 10 minutes early. To reschedule or cancel, call {{7}}.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'appointment_confirmation_friendly' AND body_text IS DISTINCT FROM $tpl$Hello {{1}},

Your appointment is *confirmed* ✅

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
📅 *Date:* {{4}}
🕐 *Time:* {{5}}
📍 *Directions:* {{6}}

Please arrive 10 minutes early. To reschedule or cancel, call {{7}}.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.whatsapp_templates SET body_text = $tpl$Hello {{1}},

Your appointment is *confirmed* ✅

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
📅 *Date:* {{4}}
🕐 *Time:* {{5}}
📍 *Directions:* {{6}}

Please arrive 10 minutes early. To reschedule or cancel, call {{7}}.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'appointment_confirmation_friendly' AND body_text IS DISTINCT FROM $tpl$Hello {{1}},

Your appointment is *confirmed* ✅

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
📅 *Date:* {{4}}
🕐 *Time:* {{5}}
📍 *Directions:* {{6}}

Please arrive 10 minutes early. To reschedule or cancel, call {{7}}.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.template_catalog SET body_text = $tpl$Dear {{1}},

This is a reminder of your *upcoming appointment*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Date:* {{4}}
*Time:* {{5}}
*Directions:* {{6}}

If you are unable to attend, please call {{7}} so the slot can be offered to another patient.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'appointment_reminder_24h_professional' AND body_text IS DISTINCT FROM $tpl$Dear {{1}},

This is a reminder of your *upcoming appointment*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Date:* {{4}}
*Time:* {{5}}
*Directions:* {{6}}

If you are unable to attend, please call {{7}} so the slot can be offered to another patient.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.whatsapp_templates SET body_text = $tpl$Dear {{1}},

This is a reminder of your *upcoming appointment*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Date:* {{4}}
*Time:* {{5}}
*Directions:* {{6}}

If you are unable to attend, please call {{7}} so the slot can be offered to another patient.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'appointment_reminder_24h_professional' AND body_text IS DISTINCT FROM $tpl$Dear {{1}},

This is a reminder of your *upcoming appointment*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Date:* {{4}}
*Time:* {{5}}
*Directions:* {{6}}

If you are unable to attend, please call {{7}} so the slot can be offered to another patient.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.template_catalog SET body_text = $tpl$Hello {{1}},

A friendly reminder of your upcoming appointment ⏰

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
📅 *Date:* {{4}}
🕐 *Time:* {{5}}
📍 *Directions:* {{6}}

Can't make it? Please call {{7}} so we can offer your slot to another patient.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'appointment_reminder_24h_friendly' AND body_text IS DISTINCT FROM $tpl$Hello {{1}},

A friendly reminder of your upcoming appointment ⏰

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
📅 *Date:* {{4}}
🕐 *Time:* {{5}}
📍 *Directions:* {{6}}

Can't make it? Please call {{7}} so we can offer your slot to another patient.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.whatsapp_templates SET body_text = $tpl$Hello {{1}},

A friendly reminder of your upcoming appointment ⏰

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
📅 *Date:* {{4}}
🕐 *Time:* {{5}}
📍 *Directions:* {{6}}

Can't make it? Please call {{7}} so we can offer your slot to another patient.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'appointment_reminder_24h_friendly' AND body_text IS DISTINCT FROM $tpl$Hello {{1}},

A friendly reminder of your upcoming appointment ⏰

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
📅 *Date:* {{4}}
🕐 *Time:* {{5}}
📍 *Directions:* {{6}}

Can't make it? Please call {{7}} so we can offer your slot to another patient.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.template_catalog SET body_text = $tpl$Dear {{1}},

Your appointment is *today*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Time:* {{4}}

Please arrive a few minutes early. If you are running late, call {{5}}.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'appointment_reminder_2h_professional' AND body_text IS DISTINCT FROM $tpl$Dear {{1}},

Your appointment is *today*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Time:* {{4}}

Please arrive a few minutes early. If you are running late, call {{5}}.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.whatsapp_templates SET body_text = $tpl$Dear {{1}},

Your appointment is *today*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Time:* {{4}}

Please arrive a few minutes early. If you are running late, call {{5}}.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'appointment_reminder_2h_professional' AND body_text IS DISTINCT FROM $tpl$Dear {{1}},

Your appointment is *today*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Time:* {{4}}

Please arrive a few minutes early. If you are running late, call {{5}}.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.template_catalog SET body_text = $tpl$Hello {{1}},

See you soon! Your appointment is *today* 🗓️

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
🕐 *Time:* {{4}}

Please arrive a few minutes early. Running late? Call {{5}}.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'appointment_reminder_2h_friendly' AND body_text IS DISTINCT FROM $tpl$Hello {{1}},

See you soon! Your appointment is *today* 🗓️

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
🕐 *Time:* {{4}}

Please arrive a few minutes early. Running late? Call {{5}}.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.whatsapp_templates SET body_text = $tpl$Hello {{1}},

See you soon! Your appointment is *today* 🗓️

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
🕐 *Time:* {{4}}

Please arrive a few minutes early. Running late? Call {{5}}.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'appointment_reminder_2h_friendly' AND body_text IS DISTINCT FROM $tpl$Hello {{1}},

See you soon! Your appointment is *today* 🗓️

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
🕐 *Time:* {{4}}

Please arrive a few minutes early. Running late? Call {{5}}.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.template_catalog SET body_text = $tpl$Dear {{1}},

Your appointment has been *cancelled*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Date:* {{4}}
*Time:* {{5}}

To book a new appointment, please call {{6}}.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'appointment_cancelled_professional' AND body_text IS DISTINCT FROM $tpl$Dear {{1}},

Your appointment has been *cancelled*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Date:* {{4}}
*Time:* {{5}}

To book a new appointment, please call {{6}}.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.whatsapp_templates SET body_text = $tpl$Dear {{1}},

Your appointment has been *cancelled*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Date:* {{4}}
*Time:* {{5}}

To book a new appointment, please call {{6}}.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'appointment_cancelled_professional' AND body_text IS DISTINCT FROM $tpl$Dear {{1}},

Your appointment has been *cancelled*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*Date:* {{4}}
*Time:* {{5}}

To book a new appointment, please call {{6}}.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.template_catalog SET body_text = $tpl$Hello {{1}},

Your appointment has been *cancelled* ❌

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
📅 *Date:* {{4}}
🕐 *Time:* {{5}}

Would you like a new time? Call us on {{6}} and we'll be happy to help.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'appointment_cancelled_friendly' AND body_text IS DISTINCT FROM $tpl$Hello {{1}},

Your appointment has been *cancelled* ❌

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
📅 *Date:* {{4}}
🕐 *Time:* {{5}}

Would you like a new time? Call us on {{6}} and we'll be happy to help.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.whatsapp_templates SET body_text = $tpl$Hello {{1}},

Your appointment has been *cancelled* ❌

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
📅 *Date:* {{4}}
🕐 *Time:* {{5}}

Would you like a new time? Call us on {{6}} and we'll be happy to help.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'appointment_cancelled_friendly' AND body_text IS DISTINCT FROM $tpl$Hello {{1}},

Your appointment has been *cancelled* ❌

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
📅 *Date:* {{4}}
🕐 *Time:* {{5}}

Would you like a new time? Call us on {{6}} and we'll be happy to help.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.template_catalog SET body_text = $tpl$Dear {{1}},

Your appointment has been *rescheduled*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*New date:* {{4}}
*New time:* {{5}}

Your previous slot is no longer booked. For any questions, call {{6}}.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'appointment_rescheduled_professional' AND body_text IS DISTINCT FROM $tpl$Dear {{1}},

Your appointment has been *rescheduled*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*New date:* {{4}}
*New time:* {{5}}

Your previous slot is no longer booked. For any questions, call {{6}}.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.whatsapp_templates SET body_text = $tpl$Dear {{1}},

Your appointment has been *rescheduled*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*New date:* {{4}}
*New time:* {{5}}

Your previous slot is no longer booked. For any questions, call {{6}}.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'appointment_rescheduled_professional' AND body_text IS DISTINCT FROM $tpl$Dear {{1}},

Your appointment has been *rescheduled*.

*Doctor:* {{2}}
*Clinic:* {{3}}
*New date:* {{4}}
*New time:* {{5}}

Your previous slot is no longer booked. For any questions, call {{6}}.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.template_catalog SET body_text = $tpl$Hello {{1}},

Your appointment has been *rescheduled* 🔄

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
📅 *New date:* {{4}}
🕐 *New time:* {{5}}

Your earlier slot is no longer booked. Questions? Call {{6}}.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'appointment_rescheduled_friendly' AND body_text IS DISTINCT FROM $tpl$Hello {{1}},

Your appointment has been *rescheduled* 🔄

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
📅 *New date:* {{4}}
🕐 *New time:* {{5}}

Your earlier slot is no longer booked. Questions? Call {{6}}.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.whatsapp_templates SET body_text = $tpl$Hello {{1}},

Your appointment has been *rescheduled* 🔄

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
📅 *New date:* {{4}}
🕐 *New time:* {{5}}

Your earlier slot is no longer booked. Questions? Call {{6}}.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'appointment_rescheduled_friendly' AND body_text IS DISTINCT FROM $tpl$Hello {{1}},

Your appointment has been *rescheduled* 🔄

👨‍⚕️ *Doctor:* {{2}}
🏥 *Clinic:* {{3}}
📅 *New date:* {{4}}
🕐 *New time:* {{5}}

Your earlier slot is no longer booked. Questions? Call {{6}}.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.template_catalog SET body_text = $tpl$Dear {{1}},

Thank you for visiting {{2}} for your appointment with {{3}}.

If you have any questions about your visit or need a follow-up appointment, please call {{4}}.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'post_visit_followup_professional' AND body_text IS DISTINCT FROM $tpl$Dear {{1}},

Thank you for visiting {{2}} for your appointment with {{3}}.

If you have any questions about your visit or need a follow-up appointment, please call {{4}}.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.whatsapp_templates SET body_text = $tpl$Dear {{1}},

Thank you for visiting {{2}} for your appointment with {{3}}.

If you have any questions about your visit or need a follow-up appointment, please call {{4}}.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'post_visit_followup_professional' AND body_text IS DISTINCT FROM $tpl$Dear {{1}},

Thank you for visiting {{2}} for your appointment with {{3}}.

If you have any questions about your visit or need a follow-up appointment, please call {{4}}.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.template_catalog SET body_text = $tpl$Hello {{1}},

Thank you for visiting {{2}} 🙏 We hope your appointment with {{3}} went well.

If you have any questions about your visit or need a follow-up appointment, call us on {{4}}.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'post_visit_followup_friendly' AND body_text IS DISTINCT FROM $tpl$Hello {{1}},

Thank you for visiting {{2}} 🙏 We hope your appointment with {{3}} went well.

If you have any questions about your visit or need a follow-up appointment, call us on {{4}}.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.whatsapp_templates SET body_text = $tpl$Hello {{1}},

Thank you for visiting {{2}} 🙏 We hope your appointment with {{3}} went well.

If you have any questions about your visit or need a follow-up appointment, call us on {{4}}.

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'post_visit_followup_friendly' AND body_text IS DISTINCT FROM $tpl$Hello {{1}},

Thank you for visiting {{2}} 🙏 We hope your appointment with {{3}} went well.

If you have any questions about your visit or need a follow-up appointment, call us on {{4}}.

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.template_catalog SET body_text = $tpl$Dear {{1}},

Thank you for choosing {{2}}.

We would value your feedback on your recent visit. It takes less than a minute:
{{3}}

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'feedback_request_professional' AND body_text IS DISTINCT FROM $tpl$Dear {{1}},

Thank you for choosing {{2}}.

We would value your feedback on your recent visit. It takes less than a minute:
{{3}}

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.whatsapp_templates SET body_text = $tpl$Dear {{1}},

Thank you for choosing {{2}}.

We would value your feedback on your recent visit. It takes less than a minute:
{{3}}

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'feedback_request_professional' AND body_text IS DISTINCT FROM $tpl$Dear {{1}},

Thank you for choosing {{2}}.

We would value your feedback on your recent visit. It takes less than a minute:
{{3}}

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.template_catalog SET body_text = $tpl$Hello {{1}},

Thank you for choosing {{2}} 💙

How was your visit? Your feedback helps us care for you better, and it takes less than a minute:
👉 {{3}}

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'feedback_request_friendly' AND body_text IS DISTINCT FROM $tpl$Hello {{1}},

Thank you for choosing {{2}} 💙

How was your visit? Your feedback helps us care for you better, and it takes less than a minute:
👉 {{3}}

Reply STOP to unsubscribe.$tpl$;
UPDATE wa.whatsapp_templates SET body_text = $tpl$Hello {{1}},

Thank you for choosing {{2}} 💙

How was your visit? Your feedback helps us care for you better, and it takes less than a minute:
👉 {{3}}

Reply STOP to unsubscribe.$tpl$ WHERE template_name = 'feedback_request_friendly' AND body_text IS DISTINCT FROM $tpl$Hello {{1}},

Thank you for choosing {{2}} 💙

How was your visit? Your feedback helps us care for you better, and it takes less than a minute:
👉 {{3}}

Reply STOP to unsubscribe.$tpl$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM wa.template_catalog WHERE body_text ~ '(â|ð|Ã|Â)') THEN RAISE EXCEPTION 'still scrambled'; END IF; END $$;
COMMIT;

INSERT INTO wa.schema_migrations(version) VALUES ('005_fix_template_emoji') ON CONFLICT DO NOTHING;
