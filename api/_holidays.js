// Cambodian public holidays that do NOT count toward a subscription (the cafe
// is treated as closed, like Sundays). Source: Royal Government sub-decrees
// on the annual public holiday calendar. UPDATE THIS LIST EVERY YEAR -- the
// Mini App reads it from /api/holidays, and the order, skip and reminder
// logic all use isHoliday() below, so this is the only place to edit.
// Dates are YYYY-MM-DD in Phnom Penh time.
export const HOLIDAYS = {
  '2026-12-29': 'Peace Day',
  '2027-01-01': 'New Year',
  '2027-01-07': 'Victory Over Genocide Day',
  '2027-03-08': 'Womens Day',
  '2027-04-14': 'Khmer New Year',
  '2027-04-15': 'Khmer New Year',
  '2027-04-16': 'Khmer New Year',
  '2027-05-01': 'Labour Day',
  '2027-05-14': 'King Birthday',
  '2027-05-20': 'Visak Bochea',
  '2027-05-24': 'Royal Ploughing Ceremony',
  '2027-06-18': 'Queen Mother Birthday',
  '2027-09-24': 'Constitution Day',
  '2027-09-29': 'Pchum Ben',
  '2027-09-30': 'Pchum Ben',
  '2027-10-01': 'Pchum Ben',
  '2027-10-15': 'King Father Commemoration Day',
  '2027-10-29': 'Coronation Day',
  '2027-11-09': 'Independence Day',
  '2027-11-12': 'Water Festival',
  '2027-11-13': 'Water Festival',
  '2027-11-14': 'Water Festival',
  '2027-12-29': 'Peace Day',
};

export function isHoliday(dateStr) {
  return Object.prototype.hasOwnProperty.call(HOLIDAYS, dateStr);
}
