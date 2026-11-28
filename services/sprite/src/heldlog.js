// Held requests wait here for the owner. Ones that carry private words are kept with the owner's key and are seen only
// while it is open; the rest must be holdable at any time, so they are kept as they are until the owner decides.
export class HeldLog {
  constructor({ plain, sealed, isPrivate }) {
    Object.assign(this, { plain, sealed, isPrivate });
  }

  get records() {
    return [...this.plain.records, ...(this.sealed.unlocked ? this.sealed.records : [])];
  }

  append(record) {
    (this.isPrivate(record) ? this.sealed : this.plain).append(record);
  }

  // While locked the sealed ones were not among `records`, so they are left as they are.
  rewrite(records) {
    this.plain.rewrite(records.filter((r) => !this.isPrivate(r)));
    const kept = records.filter(this.isPrivate);
    if (this.sealed.unlocked && (kept.length !== this.sealed.records.length || kept.some((r, i) => r !== this.sealed.records[i]))) this.sealed.rewrite(kept);
  }
}
