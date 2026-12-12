export const billingEnvironments = {
  sandbox: { port: 48763, entitlement: 'ent_01m9csrn6aktp26tcarq90pp5g', directory: 'clapgrid-billing-sandbox' },
  live: { port: 48764, entitlement: 'ent_01m9cswfje4gnecjmwv44retph', directory: 'clapgrid-billing-live' },
} as const;
export type BillingEnvironment = keyof typeof billingEnvironments;
