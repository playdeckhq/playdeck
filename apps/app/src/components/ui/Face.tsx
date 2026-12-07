"use client";

import { useState, type CSSProperties } from "react";
import { createAvatar } from "@dicebear/core";
import { shapes } from "@dicebear/collection";
import { hashHue, initials } from "@/app/p/[userId]/utils";
import { CHAIN_UI } from "@/lib/chainUi";
import { ownerLabel, ownerMeaning } from "@/lib/owner-words";
import { TINTS } from "./FaceMaker";

// One face for one persona on every screen. The owner's photo when they set one; otherwise one of the app's glowing
// busts (public/avatars, in the look of the empty-page pictures) picked by the agent id, on one of the face maker's
// tints, so the same persona looks the same everywhere and on every device. Services are never drawn as a person:
// they get a square tile with a shape mark ("Shapes" by Florian Körner, CC0).

/** The glowing busts in public/avatars, each a transparent picture that sits on any tint or theme. */
const AGENT_PICTURES = 8;

/**
 * How far a peer can be trusted, as the API reads it: the gate's three lanes (green, blue, grey) and a switched-off
 * owner. The ring around the face says the same thing everywhere.
 */
export type FaceTrust = "verified" | "peer" | "unverified" | "switched_off";

export const TRUST_WORDS: Record<FaceTrust, { label: string; meaning: string }> = {
  verified: {
    label: ownerLabel(),
    meaning: ownerMeaning(),
  },
  peer: {
    label: "Known agent",
    meaning: CHAIN_UI ? "This agent holds a token you issued. Its owner is not checked on Concordium." : "This agent holds a token you issued.",
  },
  unverified: {
    label: "Unverified",
    meaning: CHAIN_UI ? "Its owner is not verified on Concordium." : "Nobody is on record as its owner.",
  },
  switched_off: {
    label: "Switched off",
    meaning: CHAIN_UI ? "Its owner switched it off on Concordium, so it no longer acts for them." : "Its owner switched it off, so it no longer acts for them.",
  },
};

export type FaceKind = "person" | "service";

/** The tint a seed's face sits on, as a CSS colour. */
export function faceTint(seed: string): string {
  return `#${TINTS[hashHue(seed) % TINTS.length]}`;
}

// Drawing a face builds an SVG string. A page shows the same few dozen faces over and over, so each is drawn once.
const DRAWN = new Map<string, string>();
const DRAWN_LIMIT = 300;

/**
 * The picture for a seed: a glowing bust for a person, a drawn shape mark (as a data URI) for a service. `tinted`
 * paints the tint into a service mark, for places that only take an image address; a bust has a clear ground and
 * shows whatever it is placed on.
 */
export function drawnFaceUri(seed: string, { kind = "person", tinted = false }: { kind?: FaceKind; tinted?: boolean } = {}): string {
  if (kind === "person") return `/avatars/agent-${(hashHue(seed) % AGENT_PICTURES) + 1}.webp`;
  const key = `${tinted ? "t" : "-"}:${seed}`;
  const cached = DRAWN.get(key);
  if (cached) return cached;
  const backgroundColor = tinted ? [TINTS[hashHue(seed) % TINTS.length]] : undefined;
  const uri = createAvatar(shapes, { seed, backgroundColor }).toDataUri();
  if (DRAWN.size >= DRAWN_LIMIT) DRAWN.clear();
  DRAWN.set(key, uri);
  return uri;
}

interface FaceProps {
  /** The agent id. It picks the drawn face and the tint, so it must be the same on every screen. */
  seed: string | null | undefined;
  name?: string | null;
  /** The owner's own photo. When it fails to load, the drawn face takes its place. */
  src?: string | null;
  size?: number;
  kind?: FaceKind;
  /** Left out where trust is not the point, such as the owner's own face in the sidebar. */
  trust?: FaceTrust | null;
  /** Talking to this peer right now: a slow pulse, the only motion the face has. */
  active?: boolean;
  className?: string;
  style?: CSSProperties;
}

export function Face({ seed, name, src, size = 32, kind = "person", trust, active = false, className = "", style }: FaceProps) {
  const [brokenSrc, setBrokenSrc] = useState<string | null>(null);
  const photo = src && src !== brokenSrc ? src : null;
  const drawn = !photo && seed ? drawnFaceUri(seed, { kind }) : null;
  const picture = photo ?? drawn;
  const square = kind === "service";

  const classes = [
    "net-face",
    square ? "net-face--service" : "",
    trust ? `net-face--${trust}` : "",
    active ? "net-face--active" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  // Size, shape and tint are inline so the face is right on pages that do not load the network styles.
  const radius = square ? Math.round(size * 0.28) : size;
  return (
    <span
      className={classes}
      style={{
        position: "relative",
        display: "inline-grid",
        flex: "none",
        placeItems: "center",
        width: size,
        height: size,
        borderRadius: radius,
        background: seed ? faceTint(seed) : "var(--v2-surface-raised)",
        color: "var(--v2-ink-secondary)",
        fontSize: Math.max(9, Math.round(size * 0.36)),
        fontWeight: 600,
        ...style,
      }}
      role={name ? "img" : undefined}
      aria-label={name ? (trust ? `${name}, ${TRUST_WORDS[trust].label.toLowerCase()}` : name) : undefined}
      aria-hidden={name ? undefined : true}
    >
      {picture ? (
        <img
          src={picture}
          alt=""
          referrerPolicy="no-referrer"
          onError={() => setBrokenSrc(photo)}
          style={{ width: "100%", height: "100%", objectFit: "cover", borderRadius: radius, display: "block" }}
        />
      ) : (
        <span aria-hidden="true">{initials(name)}</span>
      )}
      {trust === "verified" && <span className="net-face-check" aria-hidden="true" />}
    </span>
  );
}
