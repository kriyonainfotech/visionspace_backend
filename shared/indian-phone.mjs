const separators = String.raw`[\s\(\)\-]*`;
const prefix = String.raw`(?:\+?91${separators})?`;
const format = (firstDigit) => `${separators}${prefix}${firstDigit}(?:${separators}[0-9]){9}${separators}`;

export const indianMobilePattern = format('[6-9]');
export const indianPhonePattern = format('[1-9]');
export const indianMobileMessage = 'Enter a 10-digit Indian mobile number starting with 6, 7, 8, or 9.';
export const indianPhoneMessage = 'Enter a 10-digit Indian phone number, including the area code for a landline.';

const mobileExpression = new RegExp(`^(?:${indianMobilePattern})$`, 'u');
const phoneExpression = new RegExp(`^(?:${indianPhonePattern})$`, 'u');

function normalize(value, expression) {
  return typeof value === 'string' && expression.test(value) ? value.replace(/[^0-9]/g, '').slice(-10) : '';
}

export const normalizeIndianMobile = (value) => normalize(value, mobileExpression);
export const normalizeIndianPhone = (value) => normalize(value, phoneExpression);
