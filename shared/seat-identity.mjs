export const defaultSeatFloor = 'Main floor';

export function seatKey(branch, floor, seat) {
  return JSON.stringify([branch, floor, seat].map((value) => value.toLowerCase()));
}

export function seatMapPosition({ seat, row, column }) {
  const inferred = /^([a-z])-?([1-9]|1\d|2[0-4])$/i.exec(seat);
  const mapRow = row ?? inferred?.[1].toUpperCase();
  const mapColumn = column ?? Number(inferred?.[2]);
  return mapRow && mapColumn ? { row: mapRow, column: mapColumn } : null;
}
