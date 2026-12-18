// The database stores integer paise; the public JSON uses rupees (numbers, max 2 decimals).
export const rupees = (paise) => (paise === null || paise === undefined ? null : Math.round(Number(paise)) / 100)
export const paise = (r) => Math.round(Number(r) * 100)
