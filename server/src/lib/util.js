export const escapeRegex = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const str = (value, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
