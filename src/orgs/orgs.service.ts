import { Injectable } from '@nestjs/common';
import type { BusinessDay } from '../business-time';
import { Db } from '../db';
import {
  defaultAutomation,
  defaultHours,
  defaultSla,
  defaultTemplates,
} from './defaults';
import type {
  AutomationSettings,
  Feature,
  SlaPolicy,
  Template,
} from './defaults';

export type SubscriptionStatus =
  'trialing' | 'active' | 'past_due' | 'suspended' | 'cancelled';
export type PlanId = 'trial' | 'starter' | 'pro' | 'business';
export type Org = {
  id: string;
  name: string;
  slug: string;
  status: SubscriptionStatus;
  plan: PlanId;
  endsAt: number | null;
  logoUrl: string | null;
  color: string;
  timezone: string;
  supportEmail: string;
  createdAt: number;
  businessHours: BusinessDay[];
  sla: SlaPolicy;
  automation: AutomationSettings;
  /** Null until an admin saves one. */
  emailSignature: string | null;
  templates: Template[];
  features: Feature[];
  agentLimit: number | null;
};

const parse = <T>(json: unknown, otherwise: T) =>
  typeof json === 'string' ? (JSON.parse(json) as T) : otherwise;

@Injectable()
export class OrgsService {
  constructor(private readonly db: Db) {}

  async find(by: 'id' | 'slug', value: string): Promise<Org | null> {
    const row = await this.db.first<Record<string, unknown>>(
      `select o.id, o.name, o.slug, o.status, o.plan, o.ends_at as endsAt, o.logo_url as logoUrl, o.color, o.timezone,
        o.support_email as supportEmail, o.created_at as createdAt, o.business_hours, o.sla_policy, o.automation,
        o.email_signature as emailSignature, o.email_templates, p.features, p.agent_limit as agentLimit
      from organizations o join plans p on p.id = o.plan where o.${by} = ?`,
      value,
    );
    if (!row) return null;
    const {
      business_hours,
      sla_policy,
      automation,
      email_templates,
      features,
      ...rest
    } = row;
    return {
      ...rest,
      businessHours: parse(business_hours, defaultHours),
      sla: parse(sla_policy, defaultSla),
      automation: parse(automation, defaultAutomation),
      templates: parse(email_templates, defaultTemplates),
      features: parse<Feature[]>(features, []),
    } as Org;
  }

  /** Business hours and holidays, for counting business time. */
  async schedule(org: Org) {
    const holidays = await this.db.all<{ date: string }>(
      'select date from holidays where organization_id = ?',
      org.id,
    );
    return {
      timezone: org.timezone,
      hours: org.businessHours,
      holidays: new Set(holidays.map((h) => h.date)),
    };
  }
}
