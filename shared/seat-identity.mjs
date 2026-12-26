export const defaultSeatFloor = 'Main floor';
export const maxMapRow = 999;

export function mapRowNumber(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 && value <= maxMapRow ? value : undefined;
  }
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (/^[1-9]\d{0,2}$/.test(text)) {
    const number = Number(text);
    return number <= maxMapRow ? number : undefined;
  }
  if (!/^[a-z]{1,3}$/i.test(text)) return undefined;
  let number = 0;
  for (const char of text.toUpperCase()) {
    number = number * 26 + (char.charCodeAt(0) - 64);
  }
  return number >= 1 && number <= maxMapRow ? number : undefined;
}

export function mapRowCode(value) {
  let current = mapRowNumber(value);
  if (!current) return undefined;
  let code = '';
  while (current > 0) {
    const remainder = (current - 1) % 26;
    code = String.fromCharCode(65 + remainder) + code;
    current = Math.floor((current - 1) / 26);
  }
  return code;
}

export function seatKey(branch, floor, seat) {
  return JSON.stringify([branch, floor, seat].map((value) => value.toLowerCase()));
}

export function seatMapPosition({ seat, row, column }) {
  const inferred = /^([a-z])-?(0?[1-9]|1\d|2[0-4])$/i.exec(seat);
  const mapRow = row ? mapRowCode(row) : inferred?.[1].toUpperCase();
  const mapColumn = column ?? Number(inferred?.[2]);
  return mapRow && mapColumn ? { row: mapRow, column: mapColumn } : null;
}
