// Letter index for the admin brands list. Shared by the server queries and the page.

export const ADMIN_BRAND_LETTERS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ", "#"] as const;

export function isAdminBrandLetter(value: string | null): value is string {
  return (ADMIN_BRAND_LETTERS as readonly (string | null)[]).includes(value);
}

// Index letter for a brand name: first letter with accents stripped, or "#" for digits/symbols.
export function brandIndexLetter(name: string): string {
  const first = name.trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "").charAt(0).toUpperCase().charAt(0);
  return first >= "A" && first <= "Z" ? first : "#";
}
