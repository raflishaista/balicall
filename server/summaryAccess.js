const key = value => typeof value === 'string' ? value.trim().toLowerCase() : '';

// Neither the current host nor an attendee's department establishes ownership.
// Legacy archives without creator metadata grant no department-wide access.
export function canReadSummary(user, attendees, meeting, archive) {
  if (!user || user.isGuest) return false;
  return Boolean(user.isSuperAdmin || user.isOperationsAdmin) ||
    inPersonalScope(user, attendees, meeting, archive);
}

export function inPersonalScope(user, attendees, meeting, archive) {
  if (!user || user.isGuest) return false;
  const employeeId = key(user.employeeId);
  if (!employeeId || employeeId.startsWith('guest-')) return false;

  const creatorId = key(meeting?.creatorId || archive?.creator_id);
  const department = key(user.department);
  const creatorDepartment = key(meeting?.creatorDepartment || archive?.creator_department);
  if (creatorId && !creatorId.startsWith('guest-')) {
    if (employeeId === creatorId || (department && department === creatorDepartment)) return true;
  }

  function attended(person) {
    if (!person || person.isGuest || person.guestTokenIssued || person.kickedAt) return false;
    const joined = person.livekitJoinedAt || person.joinedAt || person.joined_at;
    return key(person.employeeId ?? person.employee_id) === employeeId &&
      Boolean(joined) && Number.isFinite(new Date(joined).getTime());
  }

  const participant = meeting?.participants?.get(user.employeeId);
  if (participant?.kickedAt || participant?.isGuest || participant?.guestTokenIssued) return false;
  return attended(participant) || (Array.isArray(attendees) && attendees.some(attended));
}
