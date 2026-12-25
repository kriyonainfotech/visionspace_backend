export const staffSections = [
  { key: 'home', title: 'Home', actions: [] },
  { key: 'branches', title: 'Branch Admin', actions: [
    ['addBranch', 'Create branch admin'],
    ['editBranch', 'Edit branch admin'],
    ['removeBranch', 'Delete branch admin'],
  ] },
  { key: 'management', title: 'Management', actions: [
    ['manageStaff', 'Add, edit and delete management accounts'],
  ] },
  { key: 'attendance', title: 'Attendance', actions: [
    ['mark', 'Create manual attendance'],
    ['removeAttendance', 'Delete manual attendance'],
  ] },
  { key: 'seats', title: 'Seats', actions: [
    ['addSeat', 'Create seats'],
    ['editSeat', 'Edit seat type and position'],
    ['removeSeat', 'Delete unused seats'],
    ['assignSeat', 'Book, reserve and vacate seats'],
    ['seatQr', 'View seat attendance QR'],
  ] },
  { key: 'students', title: 'Students', actions: [
    ['addStudent', 'Create and import student registrations'],
    ['editStudent', 'Edit student profile and shift timings'],
    ['removeStudent', 'Delete student profile'],
    ['approveStudent', 'Approve, assign and renew memberships'],
    ['contacts', 'View mobile numbers and documents'],
    ['fees', 'View payment status and history'],
    ['collectFees', 'Record and verify payments'],
    ['voidPayments', 'Void recorded payments'],
  ] },
  { key: 'finance', title: 'Finance', actions: [
    ['addExpense', 'Add, edit and remove expenses'],
    ['manageCategories', 'Add expense categories'],
    ['manageAccounts', 'Create, edit and archive payment accounts'],
    ['transferFunds', 'Transfer between payment accounts'],
  ] },
  { key: 'enquiries', title: 'Enquiries', actions: [
    ['manageEnquiries', 'Mark enquiries contacted or new'],
  ] },
  { key: 'settings', title: 'Settings', actions: [
    ['membershipSettings', 'Edit membership and UPI settings'],
    ['shiftSettings', 'Edit branch admin shift defaults'],
    ['registrationSettings', 'Edit registration form settings'],
    ['whatsappSettings', 'Edit WhatsApp reminder settings'],
    ['websiteSettings', 'Edit public website content and photos'],
  ] },
  { key: 'joinQr', title: 'Join QR', actions: [] },
];
