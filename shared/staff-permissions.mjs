export const staffSections = [
  { key: 'attendance', title: 'Attendance', actions: [
    ['mark', 'Create manual attendance'], ['removeAttendance', 'Delete manual attendance'],
  ] },
  { key: 'students', title: 'Students', actions: [
    ['addStudent', 'Create student registration'], ['editStudent', 'Edit student name'],
    ['removeStudent', 'Delete unclaimed registration'], ['contacts', 'View mobile numbers'], ['fees', 'View payment status'],
    ['collectFees', 'Record membership payments'],
  ] },
  { key: 'seats', title: 'Seats', actions: [
    ['addSeat', 'Create seats'], ['editSeat', 'Edit seat type'], ['removeSeat', 'Delete unused seats'],
  ] },
];
