export const TERMS_LAST_UPDATED: string;
export const TERMS_SECTIONS: ReadonlyArray<{ title: string; body: string }>;
export const COMPANY_PRIVACY_URL: string;
export const PRIVACY_LEAD: string;
export const PRIVACY_BODY: string;
export function renderTermsHtml(): string;
export function renderPrivacyHtml(): string;