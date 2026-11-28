import { hashHue } from "@/app/p/[userId]/utils";
import type { Peer, Ring } from "@/lib/network";

// The orbit is laid out on a fixed 560-unit square and scaled to fit, so a peer lands in the same place on every
// screen and every visit: its angle comes from its agent id, its ring from how recently it was in touch. No physics.
export const ORBIT_SIZE = 560;
const CENTRE = ORBIT_SIZE / 2;

export const RINGS: { ring: Ring; radius: number; face: number; label: string }[] = [
  { ring: "today", radius: 112, face: 40, label: "today" },
  { ring: "week", radius: 186, face: 34, label: "this week" },
  { ring: "earlier", radius: 254, face: 28, label: "earlier" },
];

export const CENTRE_FACE = 68;
// Space kept between two faces on the same ring.
const GAP = 8;
const TURN = Math.PI * 2;

export interface Placed {
  peer: Peer;
  /** Centre of the face, as a share of the orbit's width and height. */
  x: number;
  y: number;
  face: number;
}

export interface Layout {
  placed: Placed[];
  /** Peers there was no room for on any ring. */
  hidden: number;
}

/**
 * Pushes the angles of one ring apart until neighbours are at least `step` apart, keeping each as close to its own
 * angle as it can. `angles` is sorted. When the ring is full the faces are spread evenly from the first one.
 */
function spread(angles: number[], step: number): number[] {
  const count = angles.length;
  if (count < 2) return angles;
  if (count * step >= TURN) return angles.map((_, index) => angles[0] + index * (TURN / count));

  const out = [...angles];
  // A forward pass opens gaps; a backward pass pulls the end back if it runs into the first face round the circle.
  // Two rounds settle every case a ring this small can hold.
  for (let round = 0; round < 2; round++) {
    for (let i = 1; i < count; i++) out[i] = Math.max(out[i], out[i - 1] + step);
    const overrun = out[count - 1] - (out[0] + TURN - step);
    if (overrun <= 0) break;
    out[count - 1] -= overrun;
    for (let i = count - 2; i >= 0; i--) out[i] = Math.min(out[i], out[i + 1] - step);
  }
  return out;
}

function angleOf(agentId: string): number {
  // hashHue gives 0 to 359. Starting at the top of the circle reads better than starting at three o'clock.
  return (hashHue(agentId) / 360) * TURN - Math.PI / 2;
}

export function layOut(peers: Peer[]): Layout {
  const placed: Placed[] = [];
  let carried: Peer[] = [];

  for (const { ring, radius, face } of RINGS) {
    const capacity = Math.floor((TURN * radius) / (face + GAP));
    // Peers that did not fit on an inner ring move out to the next one, newest first.
    const wanted = [...carried, ...peers.filter((peer) => peer.ring === ring)];
    const here = wanted.slice(0, capacity);
    carried = wanted.slice(capacity);

    const sorted = here
      .map((peer) => ({ peer, angle: angleOf(peer.agent_id) }))
      .sort((a, b) => a.angle - b.angle);
    const angles = spread(
      sorted.map((item) => item.angle),
      (face + GAP) / radius,
    );
    sorted.forEach(({ peer }, index) => {
      placed.push({
        peer,
        x: (CENTRE + radius * Math.cos(angles[index])) / ORBIT_SIZE,
        y: (CENTRE + radius * Math.sin(angles[index])) / ORBIT_SIZE,
        face,
      });
    });
  }

  return { placed, hidden: carried.length };
}
