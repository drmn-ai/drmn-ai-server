/**
 * A catalog can tell us that an ID exists, but not when it retires, what an
 * equivalent capability costs, or whether the same site key supports it.
 * Only add a replacement after checking the provider's notice and catalog.
 */
export type ModelRetirement = Readonly<{ model: string; date: string; replacement: string; source: string }>;
export type ModelLifecycle = ModelRetirement & {
	phase: 'scheduled' | 'fallback' | 'blocked';
	effective: string | null;
	replacementAllowed: boolean;
};
export function modelLifecycle(
	retirement: ModelRetirement,
	compatibilityFor: (model: string) => string | undefined,
	allowlist?: readonly string[],
	now = Date.now(),
): ModelLifecycle {
	// A key must identify the provider, endpoint, and capability, not just the vendor.
	const compatibility = compatibilityFor(retirement.model);
	const replacementAllowed = Boolean(compatibility && retirement.model !== retirement.replacement &&
		compatibility === compatibilityFor(retirement.replacement) &&
		(!allowlist || allowlist.includes(retirement.replacement)));
	// With only a date published, transition at the beginning of that UTC date.
	const cutoff = Date.parse(retirement.date);
	if (!Number.isFinite(now) || !Number.isFinite(cutoff) || now < cutoff) {
		return { ...retirement, phase: 'scheduled', effective: retirement.model, replacementAllowed };
	}
	return {
		...retirement, replacementAllowed, phase: replacementAllowed ? 'fallback' : 'blocked',
		effective: replacementAllowed ? retirement.replacement : null,
	};
}
