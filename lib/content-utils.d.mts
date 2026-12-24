export function normalizeSlug(value: unknown): string;
export function countWords(content: string): number;
export function calculateReadTime(content: string): string;
export function normalizeDate(value: unknown, filename: string): string;
export function normalizeAiParticipation(value: unknown, filename: string): number;
export function normalizeSearchText(value: string): string;
export const HIDDEN_PUBLIC_CATEGORIES: ReadonlySet<string>;
export function isPublicCategory(category: string): boolean;
