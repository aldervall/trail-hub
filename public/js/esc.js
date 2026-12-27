const CODES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Text made safe for HTML content and quoted attributes. Nothing to show (null, undefined, false) gives ''. */
export const esc = (value) => (value === false ? '' : String(value ?? '')).replace(/[&<>"']/g, (c) => CODES[c]);
