// The reasons that staff typed to open the accounts of colleagues. They belong to the one person who is signed in now.
const reasons = new Map<string, string>();
let owner = "";
/** Called with the institution and the person who is shown now, and with nothing at sign-out. Another person starts with no reasons. */
export function reasonsFor(who: string): void {
  if (who !== owner) reasons.clear();
  owner = who;
}
export const keepReason = (id: string, why: string): void => { reasons.set(id, why); };
export const keptReason = (id: string): string => reasons.get(id) ?? "";
