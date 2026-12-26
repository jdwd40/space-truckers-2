/**
 * What an arrest does (#68). The rules are the authority's (`Authority.arrest`); docs/arrests.md explains them.
 */
export const ARREST = {
  /** the fine, as a share of the contract's pay: never more than the driver has */
  fineShare: 0.5,
  /** legitimate reputation lost by an arrested trucker */
  legit: 10,
  /** professional reputation lost by an officer for a wrongful arrest */
  wrongful: 5,
  /** arrests kept in an officer's seat until the duty statement counts them (#72) */
  casesKept: 200,
  /** ended stops kept in a seat: more than can end between two saves of the world */
  endedKept: 10,
} as const;
