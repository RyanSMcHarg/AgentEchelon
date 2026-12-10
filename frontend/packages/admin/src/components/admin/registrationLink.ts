/**
 * THE REGISTRATION A NOTICE NAMED (DESIGN-EVENT-TARGETS 13.11): the admin notice's link opens the Users tab with
 * `?registration=<id>`, and the view marks that row. Only a registration id's shape is read; anything else marks nothing.
 */
export function registrationFromUrl(search: string = typeof window === 'undefined' ? '' : window.location.search): string | null {
  const id = new URLSearchParams(search).get('registration');
  return id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ? id : null;
}
