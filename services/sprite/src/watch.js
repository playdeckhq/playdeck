// Looks for new words from others in the repositories the owner listed, and has a reply drafted for each.
const MAX_DRAFTS_AN_HOUR = 20;
// Only the end of a long thread is needed to answer its last message.
const THREAD_TAIL = 12;

export class Watch {
  #me = null;
  #drafted = [];
  #round = null;
  #again = false;

  constructor({ github, replica, config, seen, now = () => new Date(), onNote = () => {} }) {
    Object.assign(this, { github, replica, config, seen, now, onNote });
    this.problem = null;
    this.last = null;
  }

  // The timer and GitHub's calls both start looks. Two at once would draft the same issue twice, so a call during a
  // look waits for it and asks for one more after: that look may have read the repository before the news came.
  tick() {
    if (this.#round) {
      this.#again = true;
      return this.#round;
    }
    this.#round = this.#rounds();
    return this.#round;
  }

  async #rounds() {
    try {
      do {
        this.#again = false;
        await this.#look();
      } while (this.#again);
    } finally {
      this.#round = null;
    }
  }

  async #look() {
    const { repos, watching } = this.config.get();
    if (!watching || !repos.length) return;
    try {
      this.#me ??= (await this.github.me()).login;
      for (const repo of repos) await this.#repo(repo);
      this.problem = null;
    } catch (error) {
      this.problem = error.message;
    }
    this.last = this.now().toISOString();
  }

  async #repo(repo) {
    const since = this.seen.records.find((r) => r.repo === repo)?.since ?? this.config.get().watchingSince;
    const issues = await this.github.issues(repo, since);
    for (const issue of issues.sort((a, b) => a.updated_at.localeCompare(b.updated_at))) {
      if (!(await this.#issue(repo, issue))) return;
      this.#mark(repo, issue.updated_at);
    }
  }

  #mark(repo, since) {
    this.seen.rewrite([...this.seen.records.filter((r) => r.repo !== repo), { repo, since }]);
  }

  // False when the hour's drafts are used up: the issue stays unseen and is taken in a later round.
  async #issue(repo, issue) {
    const comments = issue.comments ? await this.github.comments(repo, issue.number) : [];
    const thread = [{ id: 0, user: issue.user, body: issue.body, at: issue.created_at }, ...comments.map((c) => ({ id: c.id, user: c.user, body: c.body, at: c.created_at }))];
    const last = thread.at(-1);
    const key = `${repo}#${issue.number}:${last.id}`;
    const mine = last.user?.login === this.#me && (last.id !== 0 || !this.config.get().includeOwn);
    if (mine || last.user?.type === 'Bot' || this.seen.records.some((r) => r.key === key)) return true;
    const hour = this.now().getTime() - 60 * 60 * 1000;
    this.#drafted = this.#drafted.filter((at) => at > hour);
    if (this.#drafted.length >= MAX_DRAFTS_AN_HOUR) return false;
    this.#drafted.push(this.now().getTime());
    const done = await this.replica.draft({
      actor: `github:${last.user?.login ?? 'unknown'}`,
      repo,
      issue: issue.number,
      title: issue.title,
      thread: thread.slice(-THREAD_TAIL).map((m) => ({ from: m.user?.login === this.#me ? 'your owner' : m.user?.login ?? 'someone', text: m.body ?? '' })),
    });
    this.seen.append({ key, state: done.state, at: this.now().toISOString() });
    this.onNote({ repo, issue: issue.number, title: issue.title, ...done });
    return true;
  }
}
