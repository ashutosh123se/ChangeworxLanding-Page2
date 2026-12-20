const ALLOWED_PROFESSIONS = new Set([
  'Coach',
  'Counsellor',
  'Therapist',
  'Looking to start a serious business in this field',
]);

const ALLOWED_YES_NO = new Set(['Yes', 'No']);

export function sanitizeText(value, maxLen = 200) {
  if (value === undefined || value === null) return '';
  return String(value)
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, maxLen);
}

export function normalizeMobile(value) {
  const raw = sanitizeText(value, 30);
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  if (digits.length >= 10 && digits.length <= 15) {
    return raw.startsWith('+') ? `+${digits}` : `+${digits}`;
  }
  return '';
}

export function validateEnrollmentInput(payload = {}) {
  const errors = {};

  const name = sanitizeText(payload.name, 120);
  if (name.length < 2) {
    errors.name = 'Please enter your full name (at least 2 characters).';
  }

  const email = sanitizeText(payload.email, 160).toLowerCase();
  const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
  if (!emailValid) {
    errors.email = 'Please enter a valid email address.';
  }

  const rawWhatsapp = sanitizeText(payload.whatsapp, 30);
  const digitsOnly = rawWhatsapp.replace(/\D/g, '');
  if (digitsOnly.length < 10 || digitsOnly.length > 15) {
    errors.whatsapp = 'Please enter a valid 10 to 15 digit WhatsApp mobile number.';
  }
  const whatsapp = normalizeMobile(rawWhatsapp) || rawWhatsapp;

  const profession = sanitizeText(payload.profession, 100);
  if (!ALLOWED_PROFESSIONS.has(profession)) {
    errors.profession = 'Please select your profession/background.';
  }

  const experience = sanitizeText(payload.experience, 100);
  if (experience.length < 1) {
    errors.experience = 'Please share how long you have been in this field.';
  }

  const growthFramework = sanitizeText(payload.growth_framework, 10);
  if (!ALLOWED_YES_NO.has(growthFramework)) {
    errors.growth_framework = 'Please choose Yes or No for the growth support framework.';
  }

  const investRaw = sanitizeText(
    payload.invest_6499 ?? payload.invest_6599 ?? payload.invest_rs7000,
    10
  );
  if (!ALLOWED_YES_NO.has(investRaw)) {
    errors.invest_6499 = 'Please choose Yes or No for the ₹6,499 investment question.';
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
    data: {
      name,
      email,
      whatsapp,
      profession,
      experience,
      growth_framework: growthFramework,
      invest_6499: investRaw,
    },
  };
}
