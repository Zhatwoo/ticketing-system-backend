import type { BusinessDay } from '../business-time';

export type Role = 'owner' | 'admin' | 'agent' | 'employee' | 'customer';
export const priorities = ['low', 'normal', 'high', 'urgent'] as const;
export type Priority = (typeof priorities)[number];
export const features = [
  'sla',
  'automation',
  'reports',
  'custom_fields',
  'api',
  'webhooks',
  'custom_domain',
  'audit_log',
] as const;
export type Feature = (typeof features)[number];

export const isStaff = (role: Role | null) =>
  role === 'owner' || role === 'admin' || role === 'agent';
export const isAdmin = (role: Role | null) =>
  role === 'owner' || role === 'admin';

export type SlaPolicy = {
  /** Targets in business minutes. */
  targets: Record<Priority, { firstResponse: number; resolution: number }>;
  warnAtPercent: number;
  escalateToAdmins: boolean;
};
export type AutomationSettings = {
  assignment: 'off' | 'round_robin' | 'load_based';
  autoCloseDays: number;
};
export const templateIds = ['received', 'reply', 'resolved'] as const;
export type TemplateId = (typeof templateIds)[number];
export type Template = {
  id: TemplateId;
  name: string;
  subject: string;
  body: string;
};

export const defaultHours: BusinessDay[] = [0, 1, 2, 3, 4, 5, 6].map((day) => ({
  day,
  isOpen: day >= 1 && day <= 5,
  opensAt: '09:00',
  closesAt: '18:00',
}));
export const defaultSla: SlaPolicy = {
  targets: {
    urgent: { firstResponse: 60, resolution: 240 },
    high: { firstResponse: 240, resolution: 540 },
    normal: { firstResponse: 480, resolution: 1620 },
    low: { firstResponse: 540, resolution: 2700 },
  },
  warnAtPercent: 75,
  escalateToAdmins: true,
};
export const defaultAutomation: AutomationSettings = {
  assignment: 'off',
  autoCloseDays: 3,
};
export const defaultTemplates: Template[] = [
  {
    id: 'received',
    name: 'Ticket received',
    subject: 'We received your request: {{ticket.subject}}',
    body: 'Hi {{requester.name}},\n\nWe received your request. Your ticket number is {{ticket.number}}.',
  },
  {
    id: 'reply',
    name: 'New reply',
    subject: 'Re: {{ticket.subject}}',
    body: 'Hi {{requester.name}},\n\n{{message.body}}\n\nReply to this email or open your ticket: {{ticket.url}}',
  },
  {
    id: 'resolved',
    name: 'Ticket resolved',
    subject: 'Resolved: {{ticket.subject}}',
    body: 'Hi {{requester.name}},\n\nYour request is resolved. How did we do? {{ticket.ratingUrl}}',
  },
];
export const defaultCategories = ['IT', 'HR', 'Customer support'];

export const DAY = 86_400;
export const TRIAL_DAYS = 14;
/** What one payment buys. Nothing renews by itself: the owner pays again. */
export const PAID_DAYS = 30;
export const GRACE_DAYS = 7;
/** How long the data of a cancelled company is kept. */
export const KEEP_DAYS = 30;
