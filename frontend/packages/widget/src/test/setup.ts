import '@testing-library/jest-dom/vitest';
import { afterEach } from 'vitest';

// THE FRAME REMEMBERS ACROSS PAGES (`meeting/frameMemory.ts`): each test starts as a first page, remembering nothing.
afterEach(() => {
  try { localStorage.clear(); sessionStorage.clear(); } catch { /* no storage in this environment */ }
});
