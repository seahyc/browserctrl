// One spelling rule for element refs: `ref_7`, `e7` and `@e7` (the form agent-vault's fill takes)
// name the same element. Every command that takes a ref goes through here.
export const REF_RE = /^@?(?:ref_\d+|e\d+)$/;
export const isRef = s => REF_RE.test(String(s));
// The ref without its leading @ (anything else comes back unchanged).
export const refName = s => (typeof s === 'string' && REF_RE.test(s) ? s.replace(/^@/, '') : s);
