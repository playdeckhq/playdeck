/** How far the tear runs along the card, and how deep it bites, in the drawing's own units. */
const LENGTH = 1000;
const DEPTH = 16;
const STEPS = 120;

/** Any fixed number: it only picks which torn edge is drawn, and the same one has to come out every time. */
const TEAR_SEED = 7;

/** A seeded generator (mulberry32). Math.random would draw one edge on the server and another in the browser. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** How far the paper reaches at each step along the tear. */
function tornDepths(): number[] {
  const next = seeded(TEAR_SEED);
  const depths: number[] = [];
  let line = DEPTH / 2;
  for (let step = 0; step <= STEPS; step++) {
    // Torn paper keeps a slowly wandering line and frays along it, with a deeper chip now and then.
    line = Math.min(DEPTH - 5, Math.max(4, line + (next() - 0.5) * 3));
    const fray = next() < 0.18 ? (next() - 0.5) * 9 : (next() - 0.5) * 3.5;
    depths.push(Math.min(DEPTH, Math.max(0.5, line + fray)));
  }
  return depths;
}

const round = (value: number) => Math.round(value * 10) / 10;

const DEPTHS = tornDepths();
const ALONG = DEPTHS.map((_, step) => round((step / STEPS) * LENGTH));

/** The paper's edge down the left of the painting: straight on the paper's side, torn on the painting's. */
const SIDE_TEAR = `M0 0${DEPTHS.map((depth, step) => `L${round(depth)} ${ALONG[step]}`).join("")}L0 ${LENGTH}Z`;

/** The same edge along the foot of the painting, for the narrow layout where the paper sits under it. */
const FOOT_TEAR = `M0 ${DEPTH}${DEPTHS.map((depth, step) => `L${ALONG[step]} ${round(DEPTH - depth)}`).join("")}L${LENGTH} ${DEPTH}Z`;

/** The same torn edge along the foot of any picture, for other pages that use the sign-in's look (the public card). */
export function TornFoot({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox={`0 0 ${LENGTH} ${DEPTH}`} preserveAspectRatio="none" aria-hidden="true">
      <path d={FOOT_TEAR} />
    </svg>
  );
}

/** The painting beside the words, with the page's paper torn across it. A picture only: nothing in it is a control. */
export function SignInArt() {
  return (
    <div className="si-art" aria-hidden="true">
      <img src="/signin/painting.webp" alt="" width={1100} height={1453} />
      <svg className="si-tear si-tear--side" viewBox={`0 0 ${DEPTH} ${LENGTH}`} preserveAspectRatio="none">
        <path d={SIDE_TEAR} />
      </svg>
      <svg className="si-tear si-tear--foot" viewBox={`0 0 ${LENGTH} ${DEPTH}`} preserveAspectRatio="none">
        <path d={FOOT_TEAR} />
      </svg>
    </div>
  );
}
