// Sidebar menu (docs/05-screens-and-routes.md, mockup NAV). Each item lists the
// roles that see it; '*' = every signed-in user. `ready: false` items are shown
// greyed out with a "soon" tag until their epic ships — flip to true when built.
export const NAV = [
  {
    label: 'Overview',
    items: [
      { href: '/', text: 'Dashboard', roles: ['*'], ready: true },
      { href: '/approvals', text: 'Approvals', roles: ['manager', 'hr'], ready: true },
    ],
  },
  {
    label: 'Me',
    items: [
      { href: '/attendance/me', text: 'My attendance', roles: ['employee'], ready: true },
      { href: '/attendance/corrections', text: 'Attendance corrections', roles: ['employee'], ready: true },
      { href: '/leave', text: 'Leave', roles: ['employee'], ready: true },
      { href: '/me/payslips', text: 'Payslips', roles: ['employee'], ready: true },
      { href: '/me/assets', text: 'My assets', roles: ['employee'], ready: true },
      { href: '/me', text: 'My profile', roles: ['employee'], ready: true }, // ready: true <-- CHANGED (E-06)
    ],
  },
  {
    label: 'People',
    items: [
      { href: '/employees', text: 'Employees', roles: ['hr', 'manager', 'payroll'], ready: true }, // ready: true <-- CHANGED (E-04)
      { href: '/change-requests', text: 'Change requests', roles: ['hr'], ready: true }, // <-- NEW (E-07)
      { href: '/attendance/team', text: 'Team attendance', roles: ['manager'], ready: true },
      { href: '/performance', text: 'Performance reviews', roles: ['manager', 'employee'], ready: true },
      { href: '/onboarding', text: 'Onboarding', roles: ['hr', 'manager', 'asset', 'employee'], ready: true },
      { href: '/exits', text: 'Offboarding', roles: ['hr', 'asset', 'payroll', 'manager', 'employee', 'admin'], ready: true },
    ],
  },
  {
    label: 'Recruitment',
    items: [
      { href: '/requisitions', text: 'Requisitions', roles: ['manager', 'hr', 'recruiter'], ready: true },
      { href: '/vacancies', text: 'Vacancies & pipeline', roles: ['recruiter', 'hr'], ready: true },
      { href: '/offers', text: 'Offers', roles: ['recruiter', 'hr'], ready: true },
    ],
  },
  {
    label: 'Finance & assets',
    items: [
      { href: '/attendance/months', text: 'Attendance months', roles: ['payroll', 'hr'], ready: true },
      { href: '/payroll', text: 'Payroll', roles: ['payroll', 'hr'], ready: true },
      { href: '/payroll/adjustments', text: 'Adjustments', roles: ['payroll', 'hr'], ready: true },
      { href: '/loans', text: 'Staff loans', roles: ['payroll'], ready: true },
      { href: '/assets', text: 'Assets', roles: ['asset', 'hr'], ready: true },
    ],
  },
  {
    label: 'System',
    items: [
      { href: '/admin/users', text: 'Users', roles: ['admin'], ready: true }, // ready: true <-- CHANGED (E-08)
      { href: '/admin/jobs', text: 'Attendance jobs', roles: ['admin'], ready: true },
      { href: '/admin/settings', text: 'Settings', roles: ['admin'], ready: true },
      { href: '/audit', text: 'Audit log', roles: ['admin', 'hr'], ready: true },
      { href: '/reports', text: 'HR reports', roles: ['hr'], ready: true },
    ],
  },
];

/** Sections and items visible to a user, with `active` set for the current path. */
export function buildNav(user, currentPath = '/') {
  const roles = user?.roles ?? [];
  const sections = NAV.map((section) => ({
    label: section.label,
    items: section.items
      .filter((i) => i.roles.includes('*') || i.roles.some((r) => roles.includes(r)))
      .map((i) => ({ ...i, ready: i.ready === true, active: false })),
  })).filter((section) => section.items.length > 0);

  // Highlight only the most specific match (so /me/payslips doesn't also light up /me).
  const matches = (href) =>
    href === '/' ? currentPath === '/' : currentPath === href || currentPath.startsWith(`${href}/`);
  let best = null;
  for (const item of sections.flatMap((s) => s.items)) {
    if (matches(item.href) && (!best || item.href.length > best.href.length)) best = item;
  }
  if (best) best.active = true;
  return sections;
}
