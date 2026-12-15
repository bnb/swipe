export const isMac = navigator.userAgent.includes('Mac');

/** The modifier shortcuts use: Command on a Mac, Control elsewhere, as aria-keyshortcuts names it. */
export const modKey = isMac ? 'Meta' : 'Control';
