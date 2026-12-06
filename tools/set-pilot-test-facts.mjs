// Test facts for the pilot clinic's WhatsApp AI (2026-11-27), matching Priya's clinic facts and the real calendar.
// Replace with the clinic's real details (or fill the onboarding form) before going live.
//   node tools/set-pilot-test-facts.mjs
import { spawnSync } from 'node:child_process';
const fn = (o) => {
  const r = spawnSync('docker', ['exec', 'wa-postgres', 'psql', '-U', 'wa_owner', '-d', 'whatsapp_automation', '-At', '-v', 'ON_ERROR_STOP=1', '-c',
    `SELECT wa.fn_platform_action($x$${JSON.stringify(o)}$x$::jsonb)::text`], { encoding: 'utf8' });
  return (r.stdout || r.stderr).trim().slice(0, 160);
};
console.log('profile:', fn({ action: 'update_clinic_profile', actor: 'test-facts', clinic_slug: 'pilot-clinic', clinic_name: 'Ravi Ram Clinic' }));
console.log('knowledge:', fn({ action: 'set_clinic_setting', actor: 'test-facts', clinic_slug: 'pilot-clinic', setting_key: 'ai_receptionist', setting_value: {
  assistant_name: 'Priya',
  knowledge: {
    timings: 'Dr Ram: Monday to Friday, 9 AM to 5 PM (not on Saturday). Dr Ravi: Monday to Saturday, 9 AM to 1 PM. Closed on Sunday. The booking calendar always has the exact free times.',
    fees: 'Consultation fee: Rs 500.',
    services: 'General consultations with Dr Ravi and Dr Ram. No lab and no scans (no X-ray, MRI or CT) at the clinic; the doctor gives referrals.',
    faqs: 'Address: MG Road, Hyderabad. Parking: free parking at the clinic. Insurance: the clinic team confirms insurance; never promise cashless. Emergency: call 108 (ambulance) or go to the nearest hospital emergency.',
    other: "Booking for a family member is fine: use that person's name. Never share another patient's details, the doctors' personal numbers, or past prescriptions and reports. Never promise discounts. If asked whether you are a robot, say honestly that you are the clinic's AI assistant.",
  } } }));
